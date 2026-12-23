import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In } from 'typeorm';
import { ClassesService } from './classes.service';
import { Enrollment } from './entities/enrollment.entity';
import { Class } from './entities/class.entity';
import { Material } from './entities/material.entity';
import { Assignment } from './entities/assignment.entity';
import { Competency } from './entities/competency.entity';
import { RubrikAssessment } from './entities/rubrik-assessment.entity';
import { RubrikAssessmentScore } from './entities/rubrik-assessment-score.entity';
import { Program } from './entities/program.entity';
import { Batch, BatchStatus } from './entities/batch.entity';
import { User } from '../users/entities/user.entity';
import { Submission } from './entities/submission.entity';
import { Logbook } from './entities/logbook.entity';
import { MentorAsyncDay } from './entities/mentor-async-day.entity';
import { ProgramCompetency } from './entities/program-competency.entity';
import { CompetencyScore } from './entities/competency-score.entity';
import { AiEvaluatorService } from './services/ai-evaluator.service';

function mockRepository() {
  return {
    find: jest.fn<Promise<unknown[]>, [unknown?]>().mockResolvedValue([]),
    findOne: jest.fn<Promise<unknown>, [unknown?]>().mockResolvedValue(null),
    exists: jest.fn<Promise<boolean>, [unknown?]>().mockResolvedValue(false),
    save: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  };
}

describe('ClassesService.findBatchRecapClasses', () => {
  const batch = { id: 'batch-1', name: 'Batch 1', status: BatchStatus.ACTIVE };
  const program = { id: 'program-1', name: 'Web' };
  const classes = [
    {
      id: 'class-1',
      programId: program.id,
      batchId: batch.id,
      mentorId: 'mentor-1',
      program,
      batch,
    },
    {
      id: 'class-2',
      programId: program.id,
      batchId: batch.id,
      mentorId: 'mentor-2',
      program,
      batch,
    },
  ];
  let service: ClassesService;
  let batchRepository: ReturnType<typeof mockRepository>;
  let classRepository: ReturnType<typeof mockRepository>;
  let enrollmentRepository: ReturnType<typeof mockRepository>;
  let userRepository: ReturnType<typeof mockRepository>;
  let repositories: ReturnType<typeof mockRepository>[];
  let healEnrollments: jest.SpyInstance;

  beforeEach(async () => {
    const entities = [
      Enrollment,
      Class,
      Material,
      Assignment,
      Competency,
      RubrikAssessment,
      RubrikAssessmentScore,
      Program,
      Batch,
      User,
      Submission,
      Logbook,
      MentorAsyncDay,
      ProgramCompetency,
      CompetencyScore,
    ];
    repositories = entities.map(() => mockRepository());
    const module = await Test.createTestingModule({
      providers: [
        ClassesService,
        ...entities.map((entity, index) => ({
          provide: getRepositoryToken(entity),
          useValue: repositories[index],
        })),
        { provide: AiEvaluatorService, useValue: {} },
      ],
    }).compile();
    service = module.get(ClassesService);
    batchRepository = module.get(getRepositoryToken(Batch));
    classRepository = module.get(getRepositoryToken(Class));
    enrollmentRepository = module.get(getRepositoryToken(Enrollment));
    userRepository = module.get(getRepositoryToken(User));
    batchRepository.findOne.mockResolvedValue(batch);
    classRepository.find.mockResolvedValue(classes);
    classRepository.exists.mockResolvedValue(true);
    healEnrollments = jest
      .spyOn(service, 'healEnrollments')
      .mockRejectedValue(new Error('Recap must not heal enrollments'));
  });

  afterEach(() => {
    expect(healEnrollments).not.toHaveBeenCalled();
    expect(userRepository.find).not.toHaveBeenCalled();
    expect(userRepository.exists).not.toHaveBeenCalled();
    for (const repository of repositories) {
      expect(repository.save).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.delete).not.toHaveBeenCalled();
      if (
        repository !== batchRepository &&
        repository !== classRepository &&
        repository !== enrollmentRepository &&
        repository !== userRepository
      ) {
        expect(repository.find).not.toHaveBeenCalled();
        expect(repository.findOne).not.toHaveBeenCalled();
        expect(repository.exists).not.toHaveBeenCalled();
      }
    }
  });

  it.each(['admin', 'facilitator'])(
    'returns all batch classes for %s without checking mentor membership',
    async (role) => {
      const result = await service.findBatchRecapClasses(batch.id, {
        id: 'staff-1',
        roles: [role],
      });

      expect(result).toEqual(
        classes.map((cls) => ({
          id: cls.id,
          programId: cls.programId,
          batchId: cls.batchId,
          program,
          batch,
          enrolledStudents: [],
        })),
      );
      expect(classRepository.exists).not.toHaveBeenCalled();
      expect(userRepository.findOne).not.toHaveBeenCalled();
      expect(classRepository.find).toHaveBeenCalledWith({
        where: { batchId: batch.id },
        relations: { program: true, batch: true },
        order: { createdAt: 'ASC' },
      });
    },
  );

  it('returns all batch classes for a professional mentor teaching in the batch', async () => {
    const result = await service.findBatchRecapClasses(batch.id, {
      id: 'mentor-1',
      roles: ['mentor'],
      specialization: 'Professional',
    });

    expect(result.map((cls) => cls.id)).toEqual(['class-1', 'class-2']);
    expect(userRepository.findOne).not.toHaveBeenCalled();
  });

  it('rejects a stored assigned mentor without a class in the default view', async () => {
    classRepository.exists.mockResolvedValue(false);
    userRepository.findOne.mockResolvedValue({
      roles: ['mentor'],
      assignedBatchIds: [batch.id],
      specialization: 'Professional',
    });

    await expect(
      service.findBatchRecapClasses(batch.id, {
        id: 'other-mentor',
        roles: ['mentor'],
      }),
    ).rejects.toEqual(
      new ForbiddenException('Kamu tidak mengajar di batch ini.'),
    );
    expect(enrollmentRepository.find).not.toHaveBeenCalled();
    expect(userRepository.findOne).not.toHaveBeenCalled();
  });

  it('returns 64 unique mentees across seven Web classes for a stored assigned mentor without a personal class', async () => {
    const webProgram = { ...program, name: 'Web Development' };
    const webClasses = Array.from({ length: 7 }, (_, index) => ({
      ...classes[0],
      id: `web-class-${index}`,
      mentorId: `personal-mentor-${index}`,
      program: webProgram,
    }));
    classRepository.find.mockResolvedValue([
      ...webClasses,
      {
        ...classes[0],
        id: 'game-class',
        programId: 'game-program',
        program: { id: 'game-program', name: 'Game Development' },
      },
    ]);
    userRepository.findOne.mockResolvedValue({
      roles: ['mentor'],
      assignedBatchIds: [batch.id],
      specialization: 'Web',
    });
    const enrollments = webClasses.flatMap((cls, classIndex) =>
      Array.from({ length: classIndex === 0 ? 10 : 9 }, (_, index) => ({
        classId: cls.id,
        student: {
          id: `${cls.id}-student-${index}`,
          name: `Student ${classIndex}-${index}`,
          email: `student-${classIndex}-${index}@example.test`,
          avatarUrl: null,
          status: 'active',
          roles: ['student'],
        },
      })),
    );
    enrollmentRepository.find.mockResolvedValue(enrollments);

    const result = await service.findBatchRecapClasses(
      batch.id,
      {
        id: 'assigned-mentor',
        roles: ['mentor'],
        specialization: 'Professional',
      },
      true,
    );

    expect(result.map((cls) => cls.id)).toEqual(
      webClasses.map((cls) => cls.id),
    );
    const students = result.flatMap((cls) => cls.enrolledStudents);
    expect(students).toEqual(
      expect.arrayContaining(
        enrollments.map(({ student }) => ({
          id: student.id,
          name: student.name,
        })),
      ),
    );
    expect(students).toHaveLength(64);
    expect(new Set(students.map((student) => student.id)).size).toBe(64);
    expect(userRepository.findOne).toHaveBeenCalledTimes(1);
    expect(userRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'assigned-mentor' },
      select: {
        roles: true,
        programId: true,
        assignedBatchIds: true,
        specialization: true,
      },
    });
    expect(enrollmentRepository.find).toHaveBeenCalledWith({
      where: { classId: In(webClasses.map((cls) => cls.id)) },
      relations: { student: true },
    });
    expect(batchRepository.find).not.toHaveBeenCalled();
  });

  it.each([
    ['Web', ['web']],
    ['UI/UX', ['web', 'mobile']],
    ['Game', ['game']],
    ['AI', ['ai']],
    ['Professional', ['web', 'mobile', 'game', 'ai']],
    ['Unknown', []],
    ['', []],
    [null, []],
    [undefined, []],
  ])(
    'uses stored %s program scope for an assigned non-personal mentor',
    async (specialization, expectedIds) => {
      classRepository.find.mockResolvedValue(
        ['Web', 'Mobile', 'Game', 'AI'].map((name) => ({
          ...classes[0],
          id: name.toLowerCase(),
          programId: `${name}-program`,
          program: { id: `${name}-program`, name: `${name} Development` },
        })),
      );
      userRepository.findOne.mockResolvedValue({
        roles: ['mentor'],
        assignedBatchIds: [batch.id],
        specialization,
      });

      const result = await service.findBatchRecapClasses(
        batch.id,
        {
          id: 'assigned-mentor',
          roles: ['mentor'],
          specialization: 'Professional',
        },
        true,
      );

      expect(result.map((cls) => cls.id)).toEqual(expectedIds);
      if (expectedIds.length === 0) {
        expect(enrollmentRepository.find).not.toHaveBeenCalled();
      } else {
        expect(enrollmentRepository.find).toHaveBeenCalledWith({
          where: { classId: In(expectedIds) },
          relations: { student: true },
        });
      }
    },
  );

  it.each([
    { assignedBatchIds: null },
    { assignedBatchIds: undefined },
    { assignedBatchIds: [] },
    { assignedBatchIds: ['another-batch'] },
    { assignedBatchIds: batch.id },
  ])(
    'rejects a non-personal mentor without an explicit stored batch assignment ($assignedBatchIds)',
    async ({ assignedBatchIds }) => {
      userRepository.findOne.mockResolvedValue({
        roles: ['mentor'],
        assignedBatchIds,
        specialization: 'Professional',
      });

      await expect(
        service.findBatchRecapClasses(
          batch.id,
          {
            id: 'assigned-mentor',
            roles: ['mentor'],
            assignedBatchIds: [batch.id],
            specialization: 'Professional',
          },
          true,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(enrollmentRepository.find).not.toHaveBeenCalled();
      expect(batchRepository.find).not.toHaveBeenCalled();
    },
  );

  it.each([
    { roles: ['student'] },
    { roles: ['admin'] },
    { roles: ['facilitator'] },
    { roles: [] },
    { roles: null },
    { roles: 'mentor' },
  ])(
    'rejects non-personal access without a stored mentor role ($roles)',
    async ({ roles }) => {
      userRepository.findOne.mockResolvedValue({
        roles,
        assignedBatchIds: [batch.id],
        specialization: 'Professional',
      });

      await expect(
        service.findBatchRecapClasses(
          batch.id,
          {
            id: 'not-a-stored-mentor',
            roles: ['mentor'],
            specialization: 'Professional',
          },
          true,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(enrollmentRepository.find).not.toHaveBeenCalled();
    },
  );

  it('rejects a missing stored account', async () => {
    await expect(
      service.findBatchRecapClasses(
        batch.id,
        {
          id: 'missing-user',
          roles: ['mentor'],
        },
        true,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(enrollmentRepository.find).not.toHaveBeenCalled();
  });

  it('rejects a caller without identity before looking up an account', async () => {
    await expect(
      service.findBatchRecapClasses(batch.id, { roles: ['mentor'] }, true),
    ).rejects.toThrow(ForbiddenException);
    expect(userRepository.findOne).not.toHaveBeenCalled();
    expect(enrollmentRepository.find).not.toHaveBeenCalled();
  });

  it('returns no roster when stored specialization has no matching program', async () => {
    userRepository.findOne.mockResolvedValue({
      roles: ['mentor'],
      assignedBatchIds: [batch.id],
      specialization: 'Game',
    });

    await expect(
      service.findBatchRecapClasses(
        batch.id,
        {
          id: 'assigned-mentor',
          roles: ['mentor'],
          specialization: 'Professional',
        },
        true,
      ),
    ).resolves.toEqual([]);
    expect(enrollmentRepository.find).not.toHaveBeenCalled();
  });

  it('uses stored program scope for a direct mentor in the program view', async () => {
    classRepository.find.mockResolvedValue([
      ...classes.map((cls) => ({
        ...cls,
        program: { ...program, name: 'Web Development' },
      })),
      {
        ...classes[0],
        id: 'game-class',
        programId: 'game-program',
        program: { id: 'game-program', name: 'Game Development' },
      },
    ]);
    userRepository.findOne.mockResolvedValue({
      roles: ['mentor'],
      assignedBatchIds: [],
      specialization: 'Web',
    });

    const result = await service.findBatchRecapClasses(
      batch.id,
      { id: 'mentor-1', roles: ['mentor'], specialization: 'Professional' },
      true,
    );

    expect(result.map((cls) => cls.id)).toEqual(['class-1', 'class-2']);
    expect(userRepository.findOne).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '', 'Unknown'])(
    'keeps direct mentors with %p specialization own-only without a stored assignment',
    async (specialization) => {
      const result = await service.findBatchRecapClasses(batch.id, {
        id: 'mentor-1',
        roles: ['mentor'],
        specialization,
      });

      expect(result.map((cls) => cls.id)).toEqual(['class-1']);
      expect(userRepository.findOne).not.toHaveBeenCalled();
      expect(enrollmentRepository.find).toHaveBeenCalledWith({
        where: { classId: In(['class-1']) },
        relations: { student: true },
      });
    },
  );

  it.each(['admin', 'mentor'])(
    'rejects a missing batch before checking authorization for %s',
    async (role) => {
      batchRepository.findOne.mockResolvedValue(null);

      await expect(
        service.findBatchRecapClasses('missing-batch', {
          id: 'caller-1',
          roles: [role],
        }),
      ).rejects.toEqual(new NotFoundException('Batch tidak ditemukan.'));
      expect(classRepository.exists).not.toHaveBeenCalled();
      expect(classRepository.find).not.toHaveBeenCalled();
      expect(enrollmentRepository.find).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'filters and sorts students with the expected projection (program view: %s)',
    async (programView) => {
      const zara = {
        id: 'student-1',
        name: 'Zara',
        email: 'zara@example.test',
        avatarUrl: null,
        status: 'active',
        roles: ['STUDENT'],
        password: 'must-not-be-returned',
      };
      const adi = {
        id: 'student-2',
        name: 'Adi',
        email: 'adi@example.test',
        avatarUrl: '/adi.png',
        status: 'suspended',
        role: 'STUDENT',
      };
      enrollmentRepository.find.mockResolvedValue([
        { classId: 'class-1', student: zara },
        { classId: 'class-1', student: adi },
        { classId: 'class-2', student: zara },
        { classId: 'class-1', student: null },
        { classId: 'class-1', student: { id: 'unknown', roles: [] } },
        ...['admin', 'mentor', 'facilitator'].flatMap((role) => [
          { classId: 'class-1', student: { id: role, roles: [role] } },
          { classId: 'class-1', student: { id: `legacy-${role}`, role } },
        ]),
      ]);

      const result = await service.findBatchRecapClasses(
        batch.id,
        {
          roles: ['admin'],
        },
        programView,
      );

      const projectStudent = (student: typeof adi | typeof zara) =>
        programView
          ? {
              id: student.id,
              name: student.name,
            }
          : {
              id: student.id,
              name: student.name,
              email: student.email,
              avatarUrl: student.avatarUrl,
              status: student.status,
            };
      expect(result[0].enrolledStudents).toEqual([
        projectStudent(adi),
        projectStudent(zara),
      ]);
      expect(result[1].enrolledStudents).toEqual([projectStudent(zara)]);
      expect(enrollmentRepository.find).toHaveBeenCalledTimes(1);
      expect(enrollmentRepository.find).toHaveBeenCalledWith({
        where: { classId: In(['class-1', 'class-2']) },
        relations: { student: true },
      });
    },
  );

  it('returns an empty array for a batch without classes without fetching enrollments', async () => {
    classRepository.find.mockResolvedValue([]);

    await expect(
      service.findBatchRecapClasses(batch.id, { roles: ['admin'] }),
    ).resolves.toEqual([]);
    expect(enrollmentRepository.find).not.toHaveBeenCalled();
  });
});
