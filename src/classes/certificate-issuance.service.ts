import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { AuditLog } from '../audit/entities/audit-log.entity';
import { User, UserRole } from '../users/entities/user.entity';
import {
  CertificateDraftDto,
  CertificateExclusionDto,
  CertificateImportDto,
  CertificateNimDto,
  CertificateSyncDto,
} from './dto/certificate-number.dto';
import {
  CertificateIssuance,
  DOCUMENT_KINDS,
  DocumentKind,
} from './entities/certificate-issuance.entity';
import { Class } from './entities/class.entity';
import { Enrollment } from './entities/enrollment.entity';
import { certificateDocuments, metadataReady } from './certificate-publication';
import { officialMetadata } from './certificate-metadata';

type Scope = { batchId: string; programId: string };
type Key = { studentId: string; kind: DocumentKind };
type RowConflict = Key & { code: string };
const key = ({ studentId, kind }: Key) => `${studentId}:${kind}`;
const conflict = (code: string, conflicts?: RowConflict[]) =>
  new ConflictException({ code, ...(conflicts?.length ? { conflicts } : {}) });

export function isCertificateMentee(roles: readonly string[]) {
  const normalized = roles.map((role) => role.toLowerCase());
  return (
    normalized.includes('student') &&
    !normalized.some((role) =>
      ['admin', 'mentor', 'facilitator'].includes(role),
    )
  );
}

@Injectable()
export class CertificateIssuanceService {
  constructor(private readonly dataSource: DataSource) {}

  private async transaction<T>(
    operation: (manager: EntityManager) => Promise<T>,
  ) {
    try {
      return await this.dataSource.transaction(operation);
    } catch (error) {
      if (error instanceof QueryFailedError) {
        const code = (error.driverError as { code?: string }).code;
        if (['23503', '23505', '40001', '40P01'].includes(code ?? '')) {
          throw conflict('CONCURRENT_CHANGE');
        }
      }
      throw error;
    }
  }

  private async load(manager: EntityManager, scope: Scope, actorId: string) {
    const actor = await manager.getRepository(User).findOneBy({ id: actorId });
    if (!actor?.roles.includes(UserRole.ADMIN)) throw new ForbiddenException();
    // Identical row locks and order to both existing release toggles. Keep the
    // transaction at READ COMMITTED so reads after a wait see the winner's writes.
    const classes = await manager.getRepository(Class).find({
      where: scope,
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });
    if (!classes.length)
      throw new NotFoundException('Certificate scope not found');
    const classIds = classes.map((cls) => cls.id);
    const enrollments = await manager.getRepository(Enrollment).find({
      where: { classId: In(classIds) },
      relations: { student: true },
      select: {
        id: true,
        classId: true,
        studentId: true,
        documentExcluded: true,
        student: { id: true, name: true, email: true, nim: true, roles: true },
      },
    });
    const rosterMap = new Map<
      string,
      { name: string; email: string; nim: string | null; excluded: boolean }
    >();
    for (const row of enrollments) {
      if (!row.student || !isCertificateMentee(row.student.roles)) continue;
      const existing = rosterMap.get(row.studentId);
      rosterMap.set(row.studentId, {
        name: row.student.name,
        email: row.student.email ?? '',
        nim: row.student.nim ?? null,
        excluded: Boolean(existing?.excluded || row.documentExcluded),
      });
    }
    const roster = [...rosterMap.entries()].sort(([, a], [, b]) =>
      a.name.localeCompare(b.name, 'id', { sensitivity: 'base' }),
    );
    const repository = manager.getRepository(CertificateIssuance);
    const records = await repository.find({
      where: scope,
      order: { studentId: 'ASC', kind: 'ASC' },
    });
    const byKey = new Map(records.map((row) => [key(row), row]));
    const rosterIds = new Set(roster.map(([id]) => id));
    const excludedIds = new Set(
      roster.filter(([, info]) => info.excluded).map(([id]) => id),
    );
    const conflicts = new Map<string, RowConflict>();
    const officialOwners = new Map(
      records
        .filter(
          (row) =>
            row.officialNumber !== null && !excludedIds.has(row.studentId),
        )
        .map((row) => [
          JSON.stringify([row.kind, row.officialNumber]),
          key(row),
        ]),
    );
    const draftOwners = new Map<string, CertificateIssuance>();
    const flag = (row: Key, code: string) =>
      conflicts.set(key(row), {
        studentId: row.studentId,
        kind: row.kind,
        code,
      });
    for (const row of records) {
      if (row.draftNumber === null) continue;
      if (excludedIds.has(row.studentId)) continue;
      if (!rosterIds.has(row.studentId)) {
        flag(row, 'ORPHAN_DRAFT');
        continue;
      }
      const numberKey = JSON.stringify([row.kind, row.draftNumber]);
      const owner = officialOwners.get(numberKey);
      const otherDraft = draftOwners.get(numberKey);
      if ((owner && owner !== key(row)) || otherDraft)
        flag(row, 'DUPLICATE_NUMBER');
      if (otherDraft) flag(otherDraft, 'DUPLICATE_NUMBER');
      draftOwners.set(numberKey, row);
    }
    const releaseState = classes.every((cls) => cls.isCertificateReleased)
      ? ('released' as const)
      : classes.some((cls) => cls.isCertificateReleased)
        ? ('mixed' as const)
        : ('unreleased' as const);
    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          scope.batchId,
          scope.programId,
          roster.map(([id, info]) => [id, info.nim, info.excluded]),
          classes.map((cls) => [
            cls.id,
            cls.isCertificateReleased,
            cls.certificateReleasedAt,
          ]),
          records.map((row) => [
            row.studentId,
            row.kind,
            row.draftVersion,
            row.draftNumber,
          ]),
        ]),
      )
      .digest('hex');
    const metadata = officialMetadata(scope.batchId, scope.programId);
    const metadataConfigured = DOCUMENT_KINDS.every((kind) =>
      metadataReady(kind, metadata),
    );
    const summary = {
      kelulusan: { synced: 0, blank: 0, problem: 0 },
      magang: { synced: 0, blank: 0, problem: 0 },
    };
    const nimSummary = { filled: 0, blank: 0 };
    const rows = roster.map(([studentId, info]) => {
      const hasNim = Boolean(info.nim && info.nim.trim());
      if (!info.excluded) {
        if (hasNim) nimSummary.filled++;
        else nimSummary.blank++;
      }
      const document = (kind: DocumentKind) => {
        const row = byKey.get(key({ studentId, kind }));
        if (info.excluded) {
          return {
            draftNumber: null,
            officialNumber: null,
            version: row?.draftVersion ?? 0,
            status: 'excluded' as const,
            issue: null,
            readiness: 'EXCLUDED',
          };
        }
        const draftNumber = row?.draftNumber ?? null;
        const officialNumber = row?.officialNumber ?? null;
        const issue =
          conflicts.get(key({ studentId, kind }))?.code ??
          (draftNumber !== null && draftNumber !== officialNumber
            ? 'UNSYNCED_DRAFT'
            : null);
        const status = issue
          ? ('problem' as const)
          : draftNumber === null
            ? ('blank' as const)
            : ('synced' as const);
        summary[kind][status]++;
        const readiness = !officialNumber
          ? 'NUMBER_NOT_SYNCED'
          : !hasNim
            ? 'NIM_MISSING'
            : !metadataReady(kind, metadata)
              ? 'OFFICIAL_METADATA_UNAVAILABLE'
              : releaseState === 'unreleased'
                ? 'PENDING_RELEASE'
                : releaseState === 'released' &&
                    row?.publication &&
                    !certificateDocuments(null, classes[0], [row])[kind].locked &&
                    classes.every(
                      (cls) =>
                        cls.isTranscriptReleased &&
                        cls.certificateReleasedAt?.toISOString() ===
                          row.publication?.releasedAt,
                    )
                  ? 'PUBLISHED'
                  : 'NOT_PUBLISHED';
        return {
          draftNumber,
          officialNumber,
          version: row?.draftVersion ?? 0,
          status,
          issue,
          readiness,
        };
      };
      return {
        studentId,
        name: info.name,
        email: info.email,
        nim: info.nim,
        excluded: info.excluded,
        documents: {
          kelulusan: document('kelulusan'),
          magang: document('magang'),
        },
      };
    });
    const eligibleCount = rows.length - excludedIds.size;
    return {
      actor,
      classIds,
      repository,
      rosterIds,
      excludedIds,
      byKey,
      records,
      conflicts,
      response: {
        ...scope,
        revision,
        releaseState,
        metadataConfigured,
        excludedCount: excludedIds.size,
        rows,
        summary,
        nimSummary,
        complete:
          eligibleCount > 0 &&
          !conflicts.size &&
          nimSummary.blank === 0 &&
          DOCUMENT_KINDS.every((kind) => summary[kind].synced === eligibleCount),
      },
    };
  }

  roster(scope: Scope, actorId: string) {
    return this.transaction(
      async (manager) => (await this.load(manager, scope, actorId)).response,
    );
  }

  draft(
    scope: Scope,
    actorId: string,
    studentId: string,
    dto: CertificateDraftDto,
  ) {
    return this.transaction(async (manager) => {
      const state = await this.load(manager, scope, actorId);
      const identity = { ...scope, studentId, kind: dto.kind };
      const previous = state.byKey.get(key(identity));
      if (
        !state.rosterIds.has(studentId) &&
        !(previous && dto.number === null)
      ) {
        throw new NotFoundException('Mentee not found in certificate scope');
      }
      if ((previous?.draftVersion ?? 0) !== dto.expectedVersion)
        throw conflict('STALE_DRAFT');
      const draftNumber = dto.number?.trim() || null;
      if (
        draftNumber &&
        ([...draftNumber].length > 128 || /\p{Cc}/u.test(draftNumber))
      ) {
        throw new BadRequestException('Invalid certificate number');
      }
      if ((previous?.draftNumber ?? null) === draftNumber)
        return state.response;
      if (state.response.releaseState !== 'unreleased')
        throw conflict('RELEASE_ACTIVE');
      await state.repository.save({
        ...identity,
        draftNumber,
        draftVersion: dto.expectedVersion + 1,
      });
      await this.audit(manager, state.actor, 'CERTIFICATE_DRAFT', {
        ...identity,
        before: previous?.draftNumber ?? null,
        after: draftNumber,
      });
      return (await this.load(manager, scope, actorId)).response;
    });
  }

  saveNim(
    scope: Scope,
    actorId: string,
    studentId: string,
    dto: CertificateNimDto,
  ) {
    return this.transaction(async (manager) => {
      const state = await this.load(manager, scope, actorId);
      if (!state.rosterIds.has(studentId)) {
        throw new NotFoundException('Mentee not found in certificate scope');
      }
      if (state.response.releaseState !== 'unreleased')
        throw conflict('RELEASE_ACTIVE');
      const nim = dto.nim?.trim() || null;
      if (nim && ([...nim].length > 64 || /\p{Cc}/u.test(nim))) {
        throw new BadRequestException('Invalid NIM');
      }
      const userRepo = manager.getRepository(User);
      const user = await userRepo.findOne({
        where: { id: studentId },
        select: { id: true, nim: true },
      });
      if (!user) throw new NotFoundException('Mentee not found');
      if ((user.nim ?? null) === nim) return state.response;
      await userRepo.update({ id: studentId }, { nim });
      await this.audit(manager, state.actor, 'CERTIFICATE_NIM', {
        ...scope,
        studentId,
        before: user.nim ?? null,
        after: nim,
      });
      return (await this.load(manager, scope, actorId)).response;
    });
  }

  setExclusion(
    scope: Scope,
    actorId: string,
    studentId: string,
    dto: CertificateExclusionDto,
  ) {
    return this.transaction(async (manager) => {
      const state = await this.load(manager, scope, actorId);
      if (!state.rosterIds.has(studentId)) {
        throw new NotFoundException('Mentee not found in certificate scope');
      }
      const wasExcluded = state.excludedIds.has(studentId);
      if (wasExcluded === dto.excluded) return state.response;
      if (!dto.excluded && state.response.releaseState !== 'unreleased') {
        throw conflict('RELEASE_ACTIVE');
      }
      await manager
        .getRepository(Enrollment)
        .update(
          { studentId, classId: In(state.classIds) },
          { documentExcluded: dto.excluded },
        );
      if (dto.excluded) {
        for (const kind of DOCUMENT_KINDS) {
          const existing = state.byKey.get(key({ studentId, kind }));
          if (!existing) continue;
          await state.repository.update(
            { ...scope, studentId, kind },
            {
              draftNumber: null,
              officialNumber: null,
              publication: null,
              draftVersion: existing.draftVersion + 1,
            },
          );
        }
      }
      await this.audit(manager, state.actor, 'CERTIFICATE_EXCLUSION', {
        ...scope,
        studentId,
        before: wasExcluded,
        after: dto.excluded,
      });
      return (await this.load(manager, scope, actorId)).response;
    });
  }

  importCsv(scope: Scope, actorId: string, dto: CertificateImportDto) {
    return this.transaction(async (manager) => {
      const state = await this.load(manager, scope, actorId);
      if (state.response.releaseState !== 'unreleased')
        throw conflict('RELEASE_ACTIVE');
      const seen = new Set<string>();
      for (const item of dto.rows) {
        if (!state.rosterIds.has(item.studentId)) {
          throw new BadRequestException(
            `Mentee ${item.studentId} tidak ada dalam cakupan batch/program ini.`,
          );
        }
        if (seen.has(item.studentId)) {
          throw new BadRequestException(
            `Baris duplikat untuk mentee ${item.studentId} di CSV.`,
          );
        }
        seen.add(item.studentId);
        if (item.nim !== undefined && item.nim !== null) {
          const v = item.nim.trim();
          if (v && ([...v].length > 64 || /\p{Cc}/u.test(v))) {
            throw new BadRequestException('NIM tidak valid di CSV.');
          }
        }
        for (const kind of DOCUMENT_KINDS) {
          const val = item[kind];
          if (val !== undefined && val !== null) {
            const v = val.trim();
            if (v && ([...v].length > 128 || /\p{Cc}/u.test(v))) {
              throw new BadRequestException(
                `Nomor ${kind} tidak valid di CSV.`,
              );
            }
          }
        }
      }

      const userRepo = manager.getRepository(User);
      const enrollmentRepo = manager.getRepository(Enrollment);
      let updatedNimCount = 0;
      let updatedDraftCount = 0;
      let updatedExclusionCount = 0;
      const existingNims = new Map(
        state.response.rows.map((r) => [r.studentId, r.nim ?? null]),
      );

      for (const item of dto.rows) {
        const wasExcluded = state.excludedIds.has(item.studentId);
        const nextExcluded =
          item.excluded !== undefined ? item.excluded : wasExcluded;
        if (item.excluded !== undefined && item.excluded !== wasExcluded) {
          await enrollmentRepo.update(
            { studentId: item.studentId, classId: In(state.classIds) },
            { documentExcluded: item.excluded },
          );
          updatedExclusionCount++;
        }
        if (item.nim !== undefined) {
          const nextNim = item.nim?.trim() || null;
          if (existingNims.get(item.studentId) !== nextNim) {
            await userRepo.update({ id: item.studentId }, { nim: nextNim });
            updatedNimCount++;
          }
        }
        if (nextExcluded) {
          // Excluded (Non - Aktif) mentees must never retain certificate drafts/numbers/publications.
          for (const kind of DOCUMENT_KINDS) {
            const previous = state.byKey.get(
              key({ studentId: item.studentId, kind }),
            );
            if (
              previous &&
              (previous.draftNumber !== null ||
                previous.officialNumber !== null ||
                previous.publication !== null)
            ) {
              await state.repository.update(
                { ...scope, studentId: item.studentId, kind },
                {
                  draftNumber: null,
                  officialNumber: null,
                  publication: null,
                  draftVersion: previous.draftVersion + 1,
                },
              );
              updatedDraftCount++;
            }
          }
          continue;
        }
        for (const kind of DOCUMENT_KINDS) {
          if (item[kind] === undefined) continue;
          const nextDraft = item[kind]?.trim() || null;
          const identity = { ...scope, studentId: item.studentId, kind };
          const previous = state.byKey.get(key(identity));
          if ((previous?.draftNumber ?? null) === nextDraft) continue;
          await state.repository.save({
            ...identity,
            draftNumber: nextDraft,
            draftVersion: (previous?.draftVersion ?? 0) + 1,
          });
          updatedDraftCount++;
        }
      }

      if (
        updatedNimCount > 0 ||
        updatedDraftCount > 0 ||
        updatedExclusionCount > 0
      ) {
        await this.audit(manager, state.actor, 'CERTIFICATE_IMPORT', {
          ...scope,
          rowCount: dto.rows.length,
          updatedNimCount,
          updatedDraftCount,
          updatedExclusionCount,
        });
      }
      const saved = await this.load(manager, scope, actorId);
      return {
        ...saved.response,
        updatedNimCount,
        updatedDraftCount,
        updatedExclusionCount,
      };
    });
  }

  sync(scope: Scope, actorId: string, dto: CertificateSyncDto) {
    return this.transaction(async (manager) => {
      const state = await this.load(manager, scope, actorId);
      if (dto.revision !== state.response.revision)
        throw conflict('STALE_REVISION');
      if (state.conflicts.size)
        throw conflict('SYNC_CONFLICT', [...state.conflicts.values()]);
      const changes = state.records.filter(
        (row) =>
          !state.excludedIds.has(row.studentId) &&
          row.draftNumber !== null &&
          row.draftNumber !== row.officialNumber,
      );
      if (!changes.length) return { ...state.response, updatedCount: 0 };
      if (state.response.releaseState !== 'unreleased')
        throw conflict('RELEASE_ACTIVE');
      const replacements = changes.filter((row) => row.officialNumber !== null);
      if (!dto.confirmReplacement && replacements.length) {
        throw conflict(
          'SYNC_CONFLICT',
          replacements.map(({ studentId, kind }) => ({
            studentId,
            kind,
            code: 'REPLACEMENT_CONFIRMATION_REQUIRED',
          })),
        );
      }
      for (const { studentId, kind, draftNumber } of changes) {
        await state.repository.update(
          { ...scope, studentId, kind },
          { officialNumber: draftNumber, publication: null },
        );
      }
      const saved = await this.load(manager, scope, actorId);
      if (
        saved.response.revision !== state.response.revision ||
        changes.some(
          (row) =>
            saved.byKey.get(key(row))?.officialNumber !== row.draftNumber,
        )
      )
        throw conflict('CONCURRENT_CHANGE');
      await this.audit(manager, state.actor, 'CERTIFICATE_SYNC', {
        ...scope,
        changes: changes.map((row) => ({
          studentId: row.studentId,
          kind: row.kind,
          before: row.officialNumber,
          after: row.draftNumber,
        })),
      });
      return { ...saved.response, updatedCount: changes.length };
    });
  }

  private audit(
    manager: EntityManager,
    actor: User,
    action: string,
    details: object,
  ) {
    return manager.getRepository(AuditLog).insert({
      level: 'INFO',
      category: 'CERTIFICATE',
      action,
      details,
      userId: actor.id,
      timestampWib: new Date().toLocaleString('id-ID', {
        timeZone: 'Asia/Jakarta',
      }),
      userEmail: actor.email,
      userRole: actor.roles.join(','),
    });
  }
}
