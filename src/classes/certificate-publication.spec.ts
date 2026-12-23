import { EntityManager, In, IsNull, Not } from 'typeorm';
import * as metadataRegistry from './certificate-metadata';
import type { OfficialMetadata } from './certificate-metadata';
import {
  buildCertificatePayload,
  certificateDocuments,
  metadataReady,
  publishCertificates,
  withdrawCertificates,
} from './certificate-publication';
import {
  CertificateIssuance,
  DocumentKind,
} from './entities/certificate-issuance.entity';
import { Class } from './entities/class.entity';
import { Enrollment } from './entities/enrollment.entity';
import { User } from '../users/entities/user.entity';
import { computeGrading, GradingAssessment } from './grading';

// Synthetic values exist only in this spec; production registry remains empty.
const issuer = {
  place: 'Fixture City',
  issuedOn: '2026-12-22',
  signatoryName: 'Fixture Signer',
  signatoryTitle: 'Director',
};
const metadata: OfficialMetadata = {
  program: {
    name: 'Fixture Program',
    batchName: 'Fixture Batch',
    startDate: '2026-07-01',
    endDate: '2026-08-31',
  },
  issuance: { kelulusan: issuer, magang: issuer },
  skills: [
    {
      id: 'massive',
      name: 'Fixture Project',
      category: 'Hard Skill',
      description: 'Fixture description',
    },
  ],
};
const recipient = {
  name: 'Fixture Student',
  nim: '0001',
  institution: 'Fixture Campus',
  studyProgram: 'Fixture Study',
};
const assessments: GradingAssessment[] = [
  {
    id: 'micro',
    name: 'Micro',
    phase: 'Micro',
    competencies: [{ competencyId: 'micro-score', weight: 1 }],
  },
  {
    id: 'massive',
    name: 'Project',
    phase: 'Massive',
    competencies: [
      { competencyId: 'project-score', name: 'Project', weight: 1 },
    ],
  },
];
function grade(
  rubrikAssessments = assessments,
  scores = [
    { competencyId: 'micro-score', score: 65 },
    { competencyId: 'project-score', score: 95 },
  ],
) {
  return computeGrading({
    rubrikAssessments,
    competencyScores: scores,
    assignmentScores: new Map(),
    externalScores: new Map(),
  });
}
const at = new Date('2026-12-22T01:02:03.456Z');
const cls = {
  id: 'class-1',
  batchId: 'batch-1',
  programId: 'program-1',
  isCertificateReleased: false,
  certificateReleasedAt: at,
} as Class;
function row(
  kind: DocumentKind = 'kelulusan',
  studentId = 'student-1',
): CertificateIssuance {
  return {
    batchId: cls.batchId,
    programId: cls.programId,
    studentId,
    kind,
    officialNumber: `0001/${kind}`,
    draftNumber: `0001/${kind}`,
    draftVersion: 1,
    publication: null,
  };
}
function frozen(kind: DocumentKind = 'kelulusan'): CertificateIssuance {
  return {
    ...row(kind),
    publication: {
      releasedAt: at.toISOString(),
      payload: buildCertificatePayload(
        kind,
        `0001/${kind}`,
        metadata,
        recipient,
        grade(),
      )!,
    },
  };
}

afterEach(() => jest.restoreAllMocks());

describe('reviewed certificate payload and read contract', () => {
  it('has no configured official scopes by default', () => {
    expect(
      metadataRegistry.officialMetadata('batch-1', 'program-1'),
    ).toBeUndefined();
    expect(
      buildCertificatePayload(
        'kelulusan',
        '0001/K',
        undefined,
        recipient,
        grade(),
      ),
    ).toBeNull();
  });

  it('uses Massive per-skill scores and aggregate, preserving the official number and independent Magang', () => {
    const grading = grade();
    const payload = buildCertificatePayload(
      'kelulusan',
      '0001/K',
      metadata,
      recipient,
      grading,
    )!;
    expect(grading.finalScore).toBe(80);
    expect(payload).toMatchObject({
      officialNumber: '0001/K',
      grading: { totalMassiveScore: 95, items: [{ id: 'massive', score: 95 }] },
    });
    expect(payload).not.toHaveProperty('finalScore');
    expect(
      buildCertificatePayload(
        'magang',
        '0002/M',
        metadata,
        recipient,
        undefined,
      ),
    ).toEqual({
      officialNumber: '0002/M',
      recipient,
      program: metadata.program,
      issuance: issuer,
    });
  });

  it.each([
    {},
    { ...metadata, issuance: {} },
    { ...metadata, program: { ...metadata.program, startDate: '2026-02-30' } },
    { ...metadata, program: { ...metadata.program, endDate: '2025-01-01' } },
    {
      ...metadata,
      issuance: {
        ...metadata.issuance,
        kelulusan: { ...issuer, signatoryName: '' },
      },
    },
    { ...metadata, skills: null },
    { ...metadata, skills: [{ ...metadata.skills[0], description: '' }] },
    { ...metadata, skills: [metadata.skills[0], metadata.skills[0]] },
  ])('fails closed for malformed metadata %# without throwing', (invalid) => {
    expect(
      buildCertificatePayload(
        'kelulusan',
        '0001/K',
        invalid as OfficialMetadata,
        recipient,
        grade(),
      ),
    ).toBeNull();
  });

  it('does not use identity fallbacks, incomplete mappings, or untrimmed official numbers', () => {
    expect(
      buildCertificatePayload(
        'kelulusan',
        '0001/K',
        metadata,
        { ...recipient, nim: '' },
        grade(),
      ),
    ).toBeNull();
    expect(
      buildCertificatePayload(
        'kelulusan',
        ' 0001/K ',
        metadata,
        recipient,
        grade(),
      ),
    ).toBeNull();
    expect(
      buildCertificatePayload(
        'kelulusan',
        '0001/K',
        { ...metadata, skills: [{ ...metadata.skills[0], id: 'micro' }] },
        recipient,
        grade(),
      ),
    ).toBeNull();
    expect(metadataReady('magang', { ...metadata, skills: [] })).toBe(true);
    expect(metadataReady('kelulusan', { ...metadata, skills: [] })).toBe(false);
  });

  it.each([
    'CERTIFICATE_NOT_RELEASED',
    'TRANSCRIPT_NOT_RELEASED',
    'LOGBOOK_INCOMPLETE',
    'LOGBOOK_MONTH1_INCOMPLETE',
  ])('returns only a safe lock for %s', (reason) => {
    expect(
      certificateDocuments(reason, cls, [frozen(), frozen('magang')]),
    ).toEqual({
      kelulusan: { locked: true, lockReason: reason },
      magang: { locked: true, lockReason: reason },
    });
  });

  it('blocks snapshots when the reviewed scope is unavailable', () => {
    expect(certificateDocuments(null, cls, [frozen()]).kelulusan).toEqual({
      locked: true,
      lockReason: 'OFFICIAL_METADATA_UNAVAILABLE',
    });
  });

  it('returns each kind independently from a frozen snapshot, strips extra fields, and never includes Magang grading', () => {
    jest.spyOn(metadataRegistry, 'officialMetadata').mockReturnValue(metadata);
    const magang = frozen('magang');
    Object.assign(magang.publication!.payload, {
      grading: { private: true },
      extra: 'private',
    });
    const docs = certificateDocuments(null, cls, [magang]);
    expect(docs.kelulusan).toEqual({
      locked: true,
      lockReason: 'NUMBER_NOT_SYNCED',
    });
    expect(docs.magang).toEqual({
      locked: false,
      lockReason: null,
      officialNumber: '0001/magang',
      recipient,
      program: metadata.program,
      issuance: issuer,
    });
    // A later identity/grade/metadata edit does not silently rewrite the snapshot.
    jest.spyOn(metadataRegistry, 'officialMetadata').mockReturnValue({
      ...metadata,
      program: { ...metadata.program, name: 'Changed name' },
    });
    expect(certificateDocuments(null, cls, [frozen()]).kelulusan).toMatchObject(
      {
        program: { name: 'Fixture Program' },
        grading: { totalMassiveScore: 95 },
      },
    );
  });

  it.each(['missing', 'date', 'number', 'malformed'] as const)(
    'withholds a %s snapshot',
    (change) => {
      jest
        .spyOn(metadataRegistry, 'officialMetadata')
        .mockReturnValue(metadata);
      const saved = frozen();
      if (change === 'missing') saved.publication = null;
      if (change === 'date')
        saved.publication!.releasedAt = '2026-01-01T00:00:00.000Z';
      if (change === 'number') saved.officialNumber = 'DIFFERENT';
      if (change === 'malformed')
        Object.assign(saved.publication!, {
          payload: { officialNumber: saved.officialNumber },
        });
      expect(certificateDocuments(null, cls, [saved]).kelulusan).toEqual({
        locked: true,
        lockReason: 'NOT_PUBLISHED',
      });
    },
  );
});

describe('Massive certificate completeness preserves legacy grading', () => {
  it('does not certify a partially graded competency list even though legacy hasScore is true', () => {
    const partial = grade([
      {
        ...assessments[1],
        competencies: [
          { competencyId: 'project-score', weight: 0.5 },
          { competencyId: 'missing', weight: 0.5 },
        ],
      },
    ]);
    expect(partial.massiveItems[0]).toMatchObject({
      score: 80,
      hasScore: true,
    });
    expect(partial.missingMassiveCount).toBe(0);
    expect(partial.certificateMassiveReady).toBe(false);
    // Partially graded rubrics with a computed Massive score match the verified Massive recap.
    expect(
      buildCertificatePayload(
        'kelulusan',
        '0001/K',
        metadata,
        recipient,
        partial,
      ),
    ).toMatchObject({
      grading: { totalMassiveScore: 80, items: [{ id: 'massive', score: 80 }] },
    });
    // Completely ungraded Massive rubrics (hasScore=false) still fail closed.
    const ungraded = grade([assessments[1]], []);
    expect(
      buildCertificatePayload(
        'kelulusan',
        '0001/K',
        metadata,
        recipient,
        ungraded,
      ),
    ).toBeNull();
    expect(
      buildCertificatePayload('magang', '0002/M', metadata, recipient, partial),
    ).not.toBeNull();
  });

  it('rejects Micro children, shared Micro competencies, unphased assignment fallback and partial children', () => {
    const massive = {
      ...assessments[1],
      competencies: [],
      subAssessments: [{ assessmentId: 'micro', weight: 1 }],
    };
    expect(grade([assessments[0], massive]).certificateMassiveReady).toBe(
      false,
    );
    expect(
      grade([
        { ...assessments[0], competencies: assessments[1].competencies },
        assessments[1],
      ]).certificateMassiveReady,
    ).toBe(false);
    const fallback = computeGrading({
      rubrikAssessments: assessments,
      competencyScores: [],
      assignmentScores: new Map([['project', 95]]),
      externalScores: new Map(),
    });
    expect(fallback.massiveItems[0].hasScore).toBe(true);
    expect(fallback.certificateMassiveReady).toBe(false);
    const children = [
      {
        ...assessments[1],
        id: 'parent',
        competencies: [],
        subAssessments: [
          { assessmentId: 'massive', weight: 0.5 },
          { assessmentId: 'absent', weight: 0.5 },
        ],
      },
      assessments[1],
    ];
    expect(grade(children).certificateMassiveReady).toBe(false);
  });

  it('rejects floor-clamped, nonfinite and invalid-weight Massive values while keeping Micro independent', () => {
    for (const score of [0, 64, NaN, Infinity, 101]) {
      expect(
        grade(assessments, [{ competencyId: 'project-score', score }])
          .certificateMassiveReady,
      ).toBe(false);
    }
    expect(
      grade([
        {
          ...assessments[1],
          competencies: [{ competencyId: 'project-score', weight: 0.5 }],
        },
      ]).certificateMassiveReady,
    ).toBe(false);
    expect(
      grade(assessments, [{ competencyId: 'project-score', score: 95 }])
        .certificateMassiveReady,
    ).toBe(true);
  });
});

describe('publication repositories use the supplied release transaction', () => {
  function setup() {
    const records = [row(), row('magang'), row('magang', 'student-2')];
    const issuance = {
      find: jest.fn().mockResolvedValue(records),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const users = {
      find: jest.fn().mockResolvedValue([
        { id: 'student-1', ...recipient },
        { id: 'student-2', ...recipient },
      ]),
    };
    const enrollments = { find: jest.fn().mockResolvedValue([]) };
    const manager = {
      getRepository: (entity: unknown) => {
        if (entity === CertificateIssuance) return issuance;
        if (entity === User) return users;
        if (entity === Enrollment) return enrollments;
        throw new Error('Unexpected repository');
      },
    } as unknown as EntityManager;
    const students = [1, 2].map((index) => ({
      ...grade(),
      id: `student-${index}`,
      classId: cls.id,
      logbookCompletionStatus: { allAccepted: true, month1Accepted: true },
    }));
    return { records, issuance, users, enrollments, manager, students };
  }

  it('deduplicates roster, reports missing numbers per kind, and scopes every write', async () => {
    jest.spyOn(metadataRegistry, 'officialMetadata').mockReturnValue(metadata);
    const { issuance, manager, students } = setup();
    const summary = await publishCertificates(
      manager,
      [cls],
      [...students, students[0]],
      at,
    );
    expect(summary).toEqual([
      {
        batchId: cls.batchId,
        documents: {
          kelulusan: { ready: 1, blocked: 1 },
          magang: { ready: 2, blocked: 0 },
        },
      },
    ]);
    expect(issuance.find).toHaveBeenCalledWith({
      where: { batchId: cls.batchId, programId: cls.programId },
    });
    expect(issuance.update).toHaveBeenCalledTimes(3);
    expect(issuance.update).toHaveBeenCalledWith(
      {
        batchId: cls.batchId,
        programId: cls.programId,
        studentId: 'student-1',
        kind: 'kelulusan',
      },
      {
        publication: {
          releasedAt: at.toISOString(),
          payload: buildCertificatePayload(
            'kelulusan',
            '0001/kelulusan',
            metadata,
            recipient,
            grade(),
          ),
        },
      },
    );
  });

  it('withholds repeat-batch Massive attribution, while Magang stays independent', async () => {
    jest.spyOn(metadataRegistry, 'officialMetadata').mockReturnValue(metadata);
    const { manager, issuance, enrollments, students } = setup();
    enrollments.find.mockResolvedValue([
      { studentId: 'student-1', class: { batchId: 'other-batch' } },
    ]);
    await publishCertificates(manager, [cls], students, at);
    expect(issuance.update).toHaveBeenCalledTimes(2);
    expect(
      issuance.update.mock.calls.every(
        ([where]: [{ kind: string }]) => where.kind === 'magang',
      ),
    ).toBe(true);
    expect(enrollments.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          studentId: In(['student-1', 'student-2']),
          class: { programId: cls.programId },
        },
      }),
    );
  });

  it('withholds only students with incomplete logbooks', async () => {
    jest.spyOn(metadataRegistry, 'officialMetadata').mockReturnValue(metadata);
    const { manager, issuance, students } = setup();
    students[0].logbookCompletionStatus.allAccepted = false;
    const [summary] = await publishCertificates(manager, [cls], students, at);
    expect(summary.documents).toEqual({
      kelulusan: { ready: 0, blocked: 2 },
      magang: { ready: 1, blocked: 1 },
    });
    expect(issuance.update).toHaveBeenCalledTimes(1);
  });

  it.each(['legacy', 'metadata'] as const)(
    'does not publish on %s release',
    async (condition) => {
      const { manager, issuance, students } = setup();
      if (condition === 'legacy')
        jest
          .spyOn(metadataRegistry, 'officialMetadata')
          .mockReturnValue(metadata);
      await publishCertificates(
        manager,
        [{ ...cls, isCertificateReleased: condition === 'legacy' }],
        students,
        at,
      );
      expect(issuance.update).not.toHaveBeenCalled();
    },
  );

  it('rejects zero affected rows instead of reporting a ready document', async () => {
    jest.spyOn(metadataRegistry, 'officialMetadata').mockReturnValue(metadata);
    const { manager, issuance, students } = setup();
    issuance.update.mockResolvedValue({ affected: 0 });
    await expect(
      publishCertificates(manager, [cls], students, at),
    ).rejects.toMatchObject({ response: { code: 'CONCURRENT_CHANGE' } });
  });

  it('keeps fallback batches isolated with per-batch counts', async () => {
    jest.spyOn(metadataRegistry, 'officialMetadata').mockReturnValue(metadata);
    const { manager, issuance, students } = setup();
    const second = { ...cls, id: 'class-2', batchId: 'batch-2' };
    issuance.find.mockImplementation(
      ({ where }: { where: { batchId: string } }) =>
        Promise.resolve([
          {
            ...row('magang'),
            batchId: where.batchId,
            studentId:
              where.batchId === cls.batchId ? 'student-1' : 'student-2',
          },
        ]),
    );
    students[1].classId = second.id;
    const summary = await publishCertificates(
      manager,
      [cls, second],
      students,
      at,
    );
    expect(summary).toEqual(
      [cls.batchId, second.batchId].map((batchId) => ({
        batchId,
        documents: {
          kelulusan: { ready: 0, blocked: 1 },
          magang: { ready: 1, blocked: 0 },
        },
      })),
    );
    expect(issuance.update).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId: second.batchId,
        studentId: 'student-2',
      }),
      expect.any(Object),
    );
  });

  it('clears publications once per affected scope without deleting official or draft numbers', async () => {
    const { manager, issuance } = setup();
    await withdrawCertificates(manager, [cls, { ...cls, id: 'class-2' }]);
    expect(issuance.update).toHaveBeenCalledTimes(1);
    expect(issuance.update).toHaveBeenCalledWith(
      {
        batchId: cls.batchId,
        programId: cls.programId,
        publication: Not(IsNull()),
      },
      { publication: null },
    );
  });
});
