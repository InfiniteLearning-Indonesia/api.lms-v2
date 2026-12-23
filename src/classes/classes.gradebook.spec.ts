import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { FindOperator, In } from 'typeorm';
import { ClassesService } from './classes.service';

const batch = { id: 'batch-11', name: 'Batch 11', status: 'active' };
const program = { id: 'web', name: 'Web Development' };
const mentees = Array.from({ length: 64 }, (_, i) => ({
  id: `student-${i}`,
  name: `Mentee ${i}`,
  email: `mentee${i}@example.test`,
  roles: ['student'],
  password: 'excluded',
}));
const classes = [
  ...Array.from({ length: 7 }, (_, i) => ({
    id: `web-${i}`,
    programId: 'web',
    program,
    batchId: batch.id,
    batch,
    mentorId: i === 0 ? 'mentor' : 'other',
  })),
  ...['ai', 'game', 'professional'].map((id) => ({
    id,
    programId: id,
    program: { id, name: `${id} Development` },
    batchId: batch.id,
    batch,
    mentorId: 'other',
  })),
  {
    id: 'old-web',
    programId: 'web',
    program,
    batchId: 'old-batch',
    batch: { ...batch, id: 'old-batch' },
    mentorId: 'other',
  },
];
const enrollments = [
  ...mentees.map((student, i) => ({
    studentId: student.id,
    student,
    classId: `web-${Math.floor(i / 10)}`,
  })),
  { studentId: mentees[0].id, student: mentees[0], classId: 'web-6' },
  ...['ai', 'game', 'old-web'].map((id) => ({
    classId: id,
    studentId: id,
    student: { id, name: id, roles: ['student'] },
  })),
];
const comp = {
  id: 'comp',
  name: 'Syllabus',
  programId: 'web',
  isGlobal: false,
  creatorMentor: { password: 'excluded' },
};
const rubric = {
  id: 'micro',
  name: 'Initial',
  programId: 'web',
  isGlobal: false,
  phase: 'Micro',
  competencies: [{ competencyId: 'comp', weight: 1 }],
  subAssessments: [],
};

// In-memory repository filters exercise the real service scope decisions without a DB.
function matches(row: any, where: any): boolean {
  if (Array.isArray(where)) return where.some((w) => matches(row, w));
  return Object.entries(where || {}).every(([key, value]) =>
    value instanceof FindOperator
      ? value.value.includes(row[key])
      : row[key] === value,
  );
}
function repo(rows: any[] = []) {
  return {
    find: jest.fn(async (options?: any) =>
      rows.filter((row) => matches(row, options?.where)),
    ),
    findOne: jest.fn(
      async (options?: any) =>
        rows.find((row) => matches(row, options?.where)) ?? null,
    ),
    create: jest.fn((value) => value),
    save: jest.fn(async (value) => ({ id: 'created', ...value })),
  };
}

describe('Assessment gradebook scope and write eligibility', () => {
  let service: ClassesService;
  let repos: Record<string, ReturnType<typeof repo>>;
  let mentor: any;
  beforeEach(() => {
    mentor = {
      id: 'mentor',
      roles: ['mentor'],
      specialization: '',
      assignedBatchIds: [batch.id],
      programId: 'web',
    };
    repos = {
      batchRepository: repo([batch]),
      classRepository: repo(classes),
      enrollmentRepository: repo(enrollments),
      userRepository: repo([mentor, ...mentees]),
      competencyRepository: repo([
        comp,
        { id: 'global', name: 'Shared', isGlobal: true },
        { id: 'ai-comp', programId: 'ai', name: 'Syllabus' },
      ]),
      programCompetencyRepository: repo([]),
      rubrikAssessmentRepository: repo([
        rubric,
        { ...rubric, id: 'massive', phase: 'Massive' },
        { ...rubric, id: 'ai-ra', programId: 'ai' },
      ]),
      competencyScoreRepository: repo([
        { studentId: 'student-0', competencyId: 'comp', score: 81 },
        { studentId: 'student-63', competencyId: 'comp', score: 92 },
        { studentId: 'ai', competencyId: 'comp', score: 99 },
        { studentId: 'student-0', competencyId: 'ai-comp', score: 99 },
      ]),
      rubrikAssessmentScoreRepository: repo([
        { studentId: 'student-63', rubrikAssessmentId: 'massive', score: 94 },
        { studentId: 'ai', rubrikAssessmentId: 'micro', score: 99 },
      ]),
      assignmentRepository: repo([
        { id: 'a', classId: 'web-6', competency: 'comp', weight: 1 },
        {
          id: 'shared',
          classId: 'professional',
          competency: 'global',
          weight: 1,
        },
        { id: 'ai-a', classId: 'ai', competency: 'comp', weight: 1 },
        { id: 'old-a', classId: 'old-web', competency: 'comp', weight: 1 },
      ]),
      submissionRepository: repo([
        {
          assignmentId: 'a',
          studentId: 'student-63',
          score: 89,
          link: 'excluded',
          manualFeedback: 'excluded',
        },
        { assignmentId: 'a', studentId: 'ai', score: 99 },
        { assignmentId: 'ai-a', studentId: 'student-63', score: 99 },
      ]),
    };
    service = Object.assign(Object.create(ClassesService.prototype), repos);
  });

  it('returns 64 unique Web mentees and actual direct, rubric and assignment inputs; no unrelated data', async () => {
    const data = await service.findProgramGradebook(
      batch.id,
      { id: 'mentor', roles: ['mentor'], specialization: 'Professional' },
      'web',
    );
    expect(data.students).toHaveLength(64);
    expect(new Set(data.students.map((s) => s.id)).size).toBe(64);
    expect(data.students[0]).toEqual({ id: 'student-0', name: 'Mentee 0' });
    expect(data.legacyStudentIds).toHaveLength(10);
    expect(data.legacyStudentIds).not.toContain('student-63');
    expect(data.competencyScores).toHaveLength(2);
    expect(data.competencyScores).toContainEqual({
      studentId: 'student-63',
      competencyId: 'comp',
      score: 92,
    });
    expect(data.externalScores).toEqual([
      { studentId: 'student-63', rubrikAssessmentId: 'massive', score: 94 },
    ]);
    expect(data.assignments).toEqual([
      {
        id: 'a',
        competency: 'comp',
        weight: 1,
        submissions: [{ studentId: 'student-63', score: 89 }],
      },
      { id: 'shared', competency: 'global', weight: 1, submissions: [] },
    ]);
    expect(JSON.stringify(data)).not.toMatch(
      /password|creatorMentor|manualFeedback|excluded|ai-comp|ai-ra|old-a/,
    );
    expect(repos.competencyScoreRepository.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          studentId: In(data.students.map((s) => s.id)),
          competencyId: In(['comp', 'global']),
        },
      }),
    );
    expect(repos.submissionRepository.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          studentId: In(data.students.map((s) => s.id)),
          assignmentId: In(['a', 'shared']),
        },
      }),
    );
    for (const repository of Object.values(repos))
      expect(repository.save).not.toHaveBeenCalled();
  });

  it('allows assigned mentors without a personal class to direct-edit/paste in-scope rows but never CSV import or cross-program write', async () => {
    mentor.id = 'assigned';
    const data = await service.findProgramGradebook(batch.id, mentor, 'web');
    expect(data.students).toHaveLength(64);
    expect(data.legacyStudentIds).toEqual([]);
    expect(data.editableStudentIds).toHaveLength(64);
    await expect(
      service.assertGradeWriteAccess(mentor, { batchId: batch.id, programId: 'web' }, [
        { studentId: 'student-63', competencyId: 'comp', score: 88 },
      ]),
    ).resolves.toBeUndefined();
    await expect(
      service.assertGradeWriteAccess(mentor, { batchId: batch.id, programId: 'web' }, [
        { studentId: 'ai', competencyId: 'comp', score: 88 },
      ]),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.assertGradeWriteAccess(mentor, { batchId: batch.id, programId: 'ai' }, [
        { studentId: 'ai', competencyId: 'ai-comp', score: 88 },
      ]),
    ).rejects.toThrow(ForbiddenException);
    // Legacy CSV import scope stays denied for non-personal mentor
    await expect(
      service.getGradeWriteScope(mentor, batch.id, 'web'),
    ).rejects.toThrow(ForbiddenException);
  });

  it.each(['ai', 'game', 'unknown'])(
    'rejects unauthorized selected program %s before grade reads',
    async (programId) => {
      await expect(
        service.findProgramGradebook(batch.id, mentor, programId),
      ).rejects.toThrow(ForbiddenException);
      expect(repos.competencyScoreRepository.find).not.toHaveBeenCalled();
      expect(repos.submissionRepository.find).not.toHaveBeenCalled();
    },
  );

  it.each(['ai', 'game'])(
    'isolates authorized %s rows and columns separately from Web',
    async (programId) => {
      mentor.specialization = programId;
      mentor.programId = programId;
      const data = await service.findProgramGradebook(
        batch.id,
        mentor,
        programId,
      );
      expect(data.students.map((s) => s.id)).toEqual([programId]);
      expect(data.competencyScores).toEqual([]);
      expect(data.assignments).not.toContainEqual(
        expect.objectContaining({ id: 'a' }),
      );
    },
  );

  it('rejects a wrong batch before grade reads and requires an explicit program', async () => {
    repos.batchRepository.findOne.mockResolvedValueOnce({
      ...batch,
      id: 'other-batch',
    });
    await expect(
      service.findProgramGradebook('other-batch', mentor, 'web'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      service.findProgramGradebook(batch.id, mentor),
    ).rejects.toThrow(BadRequestException);
    expect(repos.competencyScoreRepository.find).not.toHaveBeenCalled();
  });

  it('allows in-scope program direct writes and rejects foreign students, foreign columns, and completed batches', async () => {
    const context = { batchId: batch.id, programId: 'web' };
    await expect(
      service.assertGradeWriteAccess(mentor, context, [
        { studentId: 'student-0', competencyId: 'comp', score: 85 },
        { studentId: 'student-63', competencyId: 'comp', score: 88 },
      ]),
    ).resolves.toBeUndefined();
    for (const cell of [
      { studentId: 'ai', competencyId: 'comp', score: 85 },
      { studentId: 'student-0', competencyId: 'ai-comp', score: 85 },
    ]) {
      await expect(
        service.assertGradeWriteAccess(mentor, context, [cell]),
      ).rejects.toThrow(ForbiddenException);
    }
    repos.classRepository.find.mockResolvedValueOnce(
      classes.map((c) => ({ ...c, batch: { ...batch, status: 'completed' } })),
    );
    await expect(
      service.getGradeWriteScope(mentor, batch.id, 'web', true),
    ).rejects.toThrow(ForbiddenException);
    await expect(service.getGradeWriteScope(mentor)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it.each(['smart', 'rubric'])(
    'keeps %s import matches inside the legacy editable roster',
    async (kind) => {
      const scores = [
        {
          email: mentees[0].email,
          targetType: 'rubrik' as const,
          targetId: 'micro',
          rubrikAssessmentId: 'micro',
          score: 86,
        },
        {
          email: mentees[63].email,
          name: mentees[0].name,
          targetType: 'rubrik' as const,
          targetId: 'micro',
          rubrikAssessmentId: 'micro',
          score: 99,
        },
      ];
      const result =
        kind === 'smart'
          ? await service.smartImportScores(mentor.id, 'web', {
              batchId: batch.id,
              scores,
            })
          : await service.importAssessmentScores(
              mentor.id,
              'web',
              scores,
              batch.id,
            );
      expect(result.importedCount).toBe(1);
      expect(repos.rubrikAssessmentScoreRepository.save).toHaveBeenCalledTimes(
        1,
      );
      expect(repos.rubrikAssessmentScoreRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({
          studentId: 'student-0',
          rubrikAssessmentId: 'micro',
          score: 86,
        }),
      );
      expect(repos.userRepository.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: In(mentees.slice(0, 10).map((s) => s.id)) },
        }),
      );
    },
  );

  it('rejects foreign import columns before creating columns or writing any scores', async () => {
    await expect(
      service.smartImportScores(mentor.id, 'web', {
        batchId: batch.id,
        newColumns: [{ name: 'New' }],
        scores: [
          {
            email: mentees[0].email,
            targetType: 'competency',
            targetId: 'ai-comp',
            score: 80,
          },
        ],
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(repos.competencyRepository.save).not.toHaveBeenCalled();
    expect(repos.competencyScoreRepository.save).not.toHaveBeenCalled();
    await expect(
      service.importAssessmentScores(
        mentor.id,
        'web',
        [{ email: mentees[0].email, rubrikAssessmentId: 'ai-ra', score: 80 }],
        batch.id,
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
