import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { AuditLog } from '../audit/entities/audit-log.entity';
import { User, UserRole } from '../users/entities/user.entity';
import { CertificateIssuanceService } from './certificate-issuance.service';
import {
  CertificateIssuance,
  DocumentKind,
} from './entities/certificate-issuance.entity';
import { Class } from './entities/class.entity';
import { Enrollment } from './entities/enrollment.entity';

const scope = { batchId: 'batch-1', programId: 'program-1' };
const identity = (
  studentId = 'student-1',
  kind: DocumentKind = 'kelulusan',
) => ({ ...scope, studentId, kind });
function saved(
  studentId = 'student-1',
  kind: DocumentKind = 'kelulusan',
  number = '0001/IL',
): CertificateIssuance {
  return {
    ...identity(studentId, kind),
    draftNumber: number,
    officialNumber: null,
    draftVersion: 1,
    publication: null,
  };
}
const clone = <T>(value: T): T => structuredClone(value);

describe('CertificateIssuanceService offline transactions', () => {
  let service: CertificateIssuanceService;
  let records: CertificateIssuance[];
  let auditRows: unknown[];
  let classes: {
    id: string;
    isCertificateReleased: boolean;
    isTranscriptReleased: boolean;
    certificateReleasedAt: Date | null;
  }[];
  let actor: { id: string; email: string; roles: UserRole[] };
  let students: {
    studentId: string;
    documentExcluded?: boolean;
    student: { name: string; email?: string; nim?: string | null; roles: string[] };
  }[];
  let manager: EntityManager;
  let transaction: jest.Mock;
  const issuance = { find: jest.fn(), save: jest.fn(), update: jest.fn() };
  const users = { findOneBy: jest.fn(), findOne: jest.fn(), update: jest.fn() };
  const classRepository = { find: jest.fn() };
  const enrollments = { find: jest.fn(), update: jest.fn() };
  const audit = { insert: jest.fn() };

  beforeEach(() => {
    jest.resetAllMocks();
    records = [];
    auditRows = [];
    classes = [
      {
        id: 'class-1',
        isCertificateReleased: false,
        isTranscriptReleased: false,
        certificateReleasedAt: null,
      },
    ];
    actor = {
      id: 'admin-1',
      email: 'admin@example.test',
      roles: [UserRole.ADMIN],
    };
    students = [1, 2].map((id) => ({
      studentId: `student-${id}`,
      documentExcluded: false,
      student: {
        name: `Fixture ${id}`,
        email: `fixture${id}@example.test`,
        nim: `2026000${id}`,
        roles: ['student'],
      },
    }));
    enrollments.update.mockImplementation(
      (
        where: { studentId: string },
        patch: { documentExcluded?: boolean },
      ) => {
        for (const s of students) {
          if (s.studentId === where.studentId && patch.documentExcluded !== undefined) {
            s.documentExcluded = patch.documentExcluded;
          }
        }
        return Promise.resolve({ affected: 1 });
      },
    );
    users.findOneBy.mockImplementation(() => Promise.resolve(actor));
    users.findOne.mockImplementation(({ where }: { where: { id: string } }) => {
      const found = students.find((s) => s.studentId === where.id);
      return Promise.resolve(found ? { id: found.studentId, nim: found.student.nim } : null);
    });
    users.update.mockImplementation(
      ({ id }: { id: string }, patch: { nim: string | null }) => {
        const found = students.find((s) => s.studentId === id);
        if (found) found.student.nim = patch.nim;
        return Promise.resolve({ affected: found ? 1 : 0 });
      },
    );
    classRepository.find.mockImplementation(() => Promise.resolve(classes));
    enrollments.find.mockImplementation(() => Promise.resolve(students));
    issuance.find.mockImplementation(() =>
      Promise.resolve(
        clone(records).sort(
          (a, b) =>
            a.studentId.localeCompare(b.studentId) ||
            a.kind.localeCompare(b.kind),
        ),
      ),
    );
    issuance.save.mockImplementation((value: CertificateIssuance) => {
      const index = records.findIndex(
        (row) => row.studentId === value.studentId && row.kind === value.kind,
      );
      if (index < 0)
        records.push({ ...value, officialNumber: null, publication: null });
      else records[index] = { ...records[index], ...value };
      return Promise.resolve(value);
    });
    issuance.update.mockImplementation(
      (
        where: ReturnType<typeof identity>,
        patch: Partial<CertificateIssuance>,
      ) => {
        const target = records.find(
          (row) => row.studentId === where.studentId && row.kind === where.kind,
        );
        if (target) Object.assign(target, patch);
        return Promise.resolve({ affected: target ? 1 : 0 });
      },
    );
    audit.insert.mockImplementation((row: unknown) => {
      auditRows.push(row);
      return Promise.resolve({});
    });
    manager = {
      getRepository: (entity: unknown) => {
        if (entity === CertificateIssuance) return issuance;
        if (entity === User) return users;
        if (entity === Class) return classRepository;
        if (entity === Enrollment) return enrollments;
        if (entity === AuditLog) return audit;
        throw new Error('Unexpected repository');
      },
    } as unknown as EntityManager;
    // Rollback-capable memory adapter verifies all-or-nothing control flow.
    // It does not replace separately required PostgreSQL migration/UAT checks.
    transaction = jest.fn(
      async (work: (manager: EntityManager) => Promise<unknown>) => {
        const beforeRecords = clone(records);
        const beforeAudits = clone(auditRows);
        try {
          return await work(manager);
        } catch (error) {
          records = beforeRecords;
          auditRows = beforeAudits;
          throw error;
        }
      },
    );
    service = new CertificateIssuanceService({
      transaction,
    } as unknown as DataSource);
  });
  const sync = async (confirmReplacement = false) => {
    const roster = await service.roster(scope, 'admin-1');
    return service.sync(scope, 'admin-1', {
      revision: roster.revision,
      confirmReplacement,
    });
  };

  it('counts two documents for each unique mentee, including other pages and excluding staff', async () => {
    students.push(students[0], {
      studentId: 'staff',
      student: { name: 'Staff', roles: ['student', 'mentor'] },
    });
    const roster = await service.roster(scope, actor.id);
    expect(roster.rows.map((row) => row.studentId)).toEqual([
      'student-1',
      'student-2',
    ]);
    expect(roster.summary).toEqual({
      kelulusan: { synced: 0, blank: 2, problem: 0 },
      magang: { synced: 0, blank: 2, problem: 0 },
    });
    expect(roster.complete).toBe(false);
    expect(roster.metadataConfigured).toBe(false);
    expect(classRepository.find).toHaveBeenCalledWith({
      where: scope,
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(enrollments.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { classId: In(['class-1']) } }),
    );
  });

  it.each(['roster', 'draft', 'sync'] as const)(
    'rejects non-admin %s in the service as well as the controller',
    async (operation) => {
      actor.roles = [UserRole.MENTOR];
      const call =
        operation === 'roster'
          ? service.roster(scope, actor.id)
          : operation === 'draft'
            ? service.draft(scope, actor.id, 'student-1', {
                kind: 'kelulusan',
                number: '0001/K',
                expectedVersion: 0,
              })
            : service.sync(scope, actor.id, {
                revision: '0'.repeat(64),
                confirmReplacement: false,
              });
      await expect(call).rejects.toBeInstanceOf(ForbiddenException);
      expect(issuance.save).not.toHaveBeenCalled();
      expect(issuance.update).not.toHaveBeenCalled();
    },
  );

  it('trims only the outside, preserves leading zero and slash, versions edits and audits atomically', async () => {
    await service.draft(scope, actor.id, 'student-1', {
      kind: 'kelulusan',
      number: ' 0001 / IL ',
      expectedVersion: 0,
    });
    expect(records[0]).toMatchObject({
      draftNumber: '0001 / IL',
      draftVersion: 1,
      officialNumber: null,
    });
    await service.draft(scope, actor.id, 'student-1', {
      kind: 'kelulusan',
      number: '0002/IL',
      expectedVersion: 1,
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      draftNumber: '0002/IL',
      draftVersion: 2,
    });
    expect(auditRows).toHaveLength(2);
    expect(auditRows[1]).toMatchObject({
      action: 'CERTIFICATE_DRAFT',
      userId: actor.id,
      details: { ...identity(), before: '0001 / IL', after: '0002/IL' },
    });
  });

  it('rejects stale drafts, non-roster students, control characters and excessive length', async () => {
    records = [saved()];
    await expect(
      service.draft(scope, actor.id, 'student-1', {
        kind: 'kelulusan',
        number: 'different',
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.draft(scope, actor.id, 'other', {
        kind: 'kelulusan',
        number: '0001',
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    for (const number of ['a\nb', 'x'.repeat(129)]) {
      await expect(
        service.draft(scope, actor.id, 'student-1', {
          kind: 'kelulusan',
          number,
          expectedVersion: 1,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(issuance.save).not.toHaveBeenCalled();
  });

  it('syncs both kinds independently across the entire roster and repeated sync makes no writes', async () => {
    records = [
      saved(),
      saved('student-1', 'magang'),
      saved('student-2', 'kelulusan', '0002/IL'),
    ];
    const result = await sync();
    expect(result.updatedCount).toBe(3);
    expect(result.summary).toEqual({
      kelulusan: { synced: 2, blank: 0, problem: 0 },
      magang: { synced: 1, blank: 1, problem: 0 },
    });
    expect(result.complete).toBe(false);
    expect(result.rows[0].documents.kelulusan.readiness).toBe(
      'OFFICIAL_METADATA_UNAVAILABLE',
    );
    expect(issuance.update).toHaveBeenCalledTimes(3);
    expect(auditRows).toHaveLength(1);
    expect(await sync()).toMatchObject({
      updatedCount: 0,
      summary: result.summary,
    });
    expect(issuance.update).toHaveBeenCalledTimes(3);
    expect(auditRows).toHaveLength(1);
  });

  it('reports NIM_MISSING when NIM is blank, saves NIM, and supports atomic CSV import of NIM and drafts', async () => {
    students[0].student.nim = null;
    records = [saved()];
    await sync();
    const before = await service.roster(scope, actor.id);
    expect(before.nimSummary).toEqual({ filled: 1, blank: 1 });
    expect(before.rows[0].documents.kelulusan.readiness).toBe('NIM_MISSING');

    const afterNim = await service.saveNim(scope, actor.id, 'student-1', {
      nim: ' 23052010099 ',
    });
    expect(afterNim.rows[0].nim).toBe('23052010099');
    expect(afterNim.nimSummary).toEqual({ filled: 2, blank: 0 });

    const imported = await service.importCsv(scope, actor.id, {
      rows: [
        {
          studentId: 'student-1',
          nim: '23052010001',
          kelulusan: '0001/IL/K',
          magang: '0001/IL/M',
        },
        {
          studentId: 'student-2',
          nim: '23052010002',
          kelulusan: '0002/IL/K',
          magang: '0002/IL/M',
        },
      ],
    });
    expect(imported.updatedNimCount).toBe(2);
    expect(imported.updatedDraftCount).toBe(4);
    expect(imported.rows[0].documents.magang.draftNumber).toBe('0001/IL/M');
    expect(imported.rows[1].nim).toBe('23052010002');
  });

  it('blank drafts retain the previously synced official number and stay blank in counts', async () => {
    records = [{ ...saved(), officialNumber: '0001/IL', draftNumber: null }];
    const result = await sync();
    expect(result).toMatchObject({
      updatedCount: 0,
      complete: false,
      summary: { kelulusan: { blank: 2 } },
    });
    expect(records[0].officialNumber).toBe('0001/IL');
    expect(issuance.update).not.toHaveBeenCalled();
  });

  it.each(['draft', 'official', 'orphan'] as const)(
    'rejects %s conflicts before any partial sync',
    async (conflictType) => {
      records = [
        saved(),
        saved('student-2', 'kelulusan', '0002/IL'),
        saved('student-2', 'magang', '0003/IL'),
      ];
      if (conflictType === 'draft')
        records[1].draftNumber = records[0].draftNumber;
      if (conflictType === 'official') {
        records[1].officialNumber = records[0].draftNumber;
        records[1].draftNumber = null;
      }
      if (conflictType === 'orphan') records.push(saved('outside'));
      const before = clone(records);
      await expect(sync()).rejects.toMatchObject({
        response: {
          code: 'SYNC_CONFLICT',
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- Jest asymmetric matcher.
          conflicts: expect.arrayContaining([
            expect.objectContaining({
              code:
                conflictType === 'orphan' ? 'ORPHAN_DRAFT' : 'DUPLICATE_NUMBER',
            }),
          ]),
        },
      });
      expect(records).toEqual(before);
      expect(issuance.update).not.toHaveBeenCalled();
    },
  );

  it('requires explicit replacement confirmation and then reconciles stored results', async () => {
    records = [{ ...saved(), officialNumber: 'OLD/IL' }];
    await expect(sync()).rejects.toMatchObject({
      response: {
        conflicts: [
          {
            studentId: 'student-1',
            kind: 'kelulusan',
            code: 'REPLACEMENT_CONFIRMATION_REQUIRED',
          },
        ],
      },
    });
    expect(issuance.update).not.toHaveBeenCalled();
    const result = await sync(true);
    expect(result.updatedCount).toBe(1);
    expect(result.rows[0].documents.kelulusan.officialNumber).toBe('0001/IL');
    expect(auditRows[0]).toMatchObject({
      details: {
        changes: [
          {
            studentId: 'student-1',
            kind: 'kelulusan',
            before: 'OLD/IL',
            after: '0001/IL',
          },
        ],
      },
    });
  });

  it('rejects stale roster revision before sync', async () => {
    const roster = await service.roster(scope, actor.id);
    records = [saved()];
    await expect(
      service.sync(scope, actor.id, {
        revision: roster.revision,
        confirmReplacement: false,
      }),
    ).rejects.toMatchObject({ response: { code: 'STALE_REVISION' } });
    expect(issuance.update).not.toHaveBeenCalled();
  });

  it.each(['released', 'mixed'] as const)(
    'blocks changes during a %s release while allowing idempotent reads and sync',
    async (state) => {
      records = [saved()];
      classes[0].isCertificateReleased = true;
      if (state === 'mixed')
        classes.push({
          ...classes[0],
          id: 'class-2',
          isCertificateReleased: false,
        });
      await expect(sync()).rejects.toMatchObject({
        response: { code: 'RELEASE_ACTIVE' },
      });
      await expect(
        service.draft(scope, actor.id, 'student-1', {
          kind: 'kelulusan',
          number: 'new',
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ response: { code: 'RELEASE_ACTIVE' } });
      records[0].officialNumber = records[0].draftNumber;
      expect(await sync()).toMatchObject({
        updatedCount: 0,
        releaseState: state,
      });
      await service.draft(scope, actor.id, 'student-1', {
        kind: 'kelulusan',
        number: records[0].draftNumber,
        expectedVersion: 1,
      });
      expect(issuance.save).not.toHaveBeenCalled();
    },
  );

  it('rolls back all writes when audit or reconciliation fails', async () => {
    records = [saved(), saved('student-2', 'magang')];
    audit.insert.mockRejectedValueOnce(new Error('audit failed'));
    await expect(sync()).rejects.toThrow('audit failed');
    expect(records.every((row) => row.officialNumber === null)).toBe(true);
    expect(auditRows).toEqual([]);
    issuance.update.mockResolvedValue({ affected: 0 });
    await expect(sync()).rejects.toMatchObject({
      response: { code: 'CONCURRENT_CHANGE' },
    });
    expect(records.every((row) => row.officialNumber === null)).toBe(true);
  });

  it('rolls back earlier sync writes on a later unique violation and translates database conflicts', async () => {
    records = [saved(), saved('student-2', 'magang')];
    issuance.update
      .mockImplementationOnce(
        (_where: unknown, patch: Partial<CertificateIssuance>) => {
          Object.assign(records[0], patch);
          return Promise.resolve({ affected: 1 });
        },
      )
      .mockRejectedValueOnce(
        new QueryFailedError(
          'offline',
          [],
          Object.assign(new Error('duplicate'), { code: '23505' }),
        ),
      );
    await expect(sync()).rejects.toMatchObject({
      response: { code: 'CONCURRENT_CHANGE' },
    });
    expect(records.every((row) => row.officialNumber === null)).toBe(true);
    expect(auditRows).toEqual([]);
  });

  it('excludes Non-Aktif mentees during CSV import, skips their numbers, and keeps scope complete for active mentees', async () => {
    const imported = await service.importCsv(scope, actor.id, {
      rows: [
        {
          studentId: 'student-1',
          nim: '20260001',
          kelulusan: '0880/IL-PM/XII/2026',
          magang: '391/IL-INTERN/XII/2026',
          excluded: false,
        },
        {
          studentId: 'student-2',
          nim: '20260002',
          kelulusan: '0881/IL-PM/XII/2026',
          magang: '392/IL-INTERN/XII/2026',
          excluded: true,
        },
      ],
    });
    expect(imported.excludedCount).toBe(1);
    expect(imported.updatedExclusionCount).toBe(1);
    const excludedRow = imported.rows.find((r) => r.studentId === 'student-2')!;
    expect(excludedRow.excluded).toBe(true);
    expect(excludedRow.documents.kelulusan).toMatchObject({
      draftNumber: null,
      officialNumber: null,
      status: 'excluded',
      readiness: 'EXCLUDED',
    });
    expect(imported.nimSummary).toEqual({ filled: 1, blank: 0 });
    expect(records.some((r) => r.studentId === 'student-2')).toBe(false);

    const synced = await sync();
    expect(synced.updatedCount).toBe(2);
    expect(synced.complete).toBe(true);
  });

  it('allows excluding a mentee immediately even while released and clears their publication', async () => {
    records = [
      {
        ...saved('student-1', 'kelulusan', '0880/IL-PM/XII/2026'),
        officialNumber: '0880/IL-PM/XII/2026',
        publication: { releasedAt: '2026-12-29T00:00:00.000Z', payload: {} as any },
      },
    ];
    classes[0].isCertificateReleased = true;
    const after = await service.setExclusion(scope, actor.id, 'student-1', {
      excluded: true,
    });
    expect(after.excludedCount).toBe(1);
    expect(records[0].officialNumber).toBeNull();
    expect(records[0].publication).toBeNull();
    // Re-including while released is rejected until withdrawn
    await expect(
      service.setExclusion(scope, actor.id, 'student-1', { excluded: false }),
    ).rejects.toMatchObject({ response: { code: 'RELEASE_ACTIVE' } });
  });
});
