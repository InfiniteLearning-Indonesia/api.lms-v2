import { ConflictException } from '@nestjs/common';
import { EntityManager, In, IsNull, Not } from 'typeorm';
import { User } from '../users/entities/user.entity';
import type { Class } from './entities/class.entity';
import { Enrollment } from './entities/enrollment.entity';
import {
  CertificateIssuance,
  DocumentKind,
} from './entities/certificate-issuance.entity';
import type { GradingResult } from './grading';

import {
  officialMetadata,
  type OfficialMetadata,
  type Issuer,
  type Skill,
} from './certificate-metadata';

export interface CertificatePayload {
  officialNumber: string;
  recipient: {
    name: string;
    nim: string;
    institution: string;
    studyProgram: string;
  };
  program: OfficialMetadata['program'];
  issuance: Issuer;
  grading?: { items: (Skill & { score: number })[]; totalMassiveScore: number };
}
export interface CertificatePublication {
  releasedAt: string;
  payload: CertificatePayload;
}

type Grade = Pick<
  GradingResult,
  'massiveItems' | 'totalMassiveScore' | 'certificateMassiveReady'
>;
type ReleaseStudent = Grade & {
  id: string;
  classId: string;
  documentExcluded?: boolean;
  logbookCompletionStatus: { allAccepted: boolean; month1Accepted: boolean };
};
const filled = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim();
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isoDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value
  );
};
const validNumber = (value: unknown): value is string =>
  filled(value) &&
  value === value.trim() &&
  [...value].length <= 128 &&
  !/\p{Cc}/u.test(value);
const validProgram = (value: unknown): value is OfficialMetadata['program'] =>
  record(value) &&
  filled(value.name) &&
  filled(value.batchName) &&
  isoDate(value.startDate) &&
  isoDate(value.endDate) &&
  value.startDate <= value.endDate;
const validIssuer = (value: unknown): value is Issuer =>
  record(value) &&
  [value.place, value.signatoryName, value.signatoryTitle].every(filled) &&
  isoDate(value.issuedOn);
const validSkill = (value: unknown): value is Skill =>
  record(value) &&
  [value.id, value.name, value.description].every(filled) &&
  (value.category === 'Hard Skill' || value.category === 'Soft Skill');
const validScore = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 65 &&
  value <= 100;
const optionalText = (value: unknown): value is string =>
  typeof value === 'string';
const validRecipient = (
  value: unknown,
): value is CertificatePayload['recipient'] =>
  record(value) &&
  filled(value.name) &&
  filled(value.nim) &&
  optionalText(value.institution) &&
  optionalText(value.studyProgram);

export function metadataReady(
  kind: DocumentKind,
  metadata: OfficialMetadata | undefined,
): boolean {
  if (
    !metadata ||
    !validProgram(metadata.program) ||
    !validIssuer(metadata.issuance?.[kind])
  )
    return false;
  return (
    kind === 'magang' ||
    (Array.isArray(metadata.skills) &&
      metadata.skills.length > 0 &&
      metadata.skills.every(validSkill) &&
      new Set(metadata.skills.map((skill) => skill.id)).size ===
        metadata.skills.length)
  );
}

// Validate JSONB on reads and project only the public contract. A locked or
// malformed snapshot never leaks a number, recipient, grade or extra fields.
function safePayload(
  kind: DocumentKind,
  value: unknown,
): CertificatePayload | null {
  if (
    !record(value) ||
    !validNumber(value.officialNumber) ||
    !validRecipient(value.recipient) ||
    !validProgram(value.program) ||
    !validIssuer(value.issuance)
  )
    return null;
  const { name, nim, institution, studyProgram } = value.recipient;
  const { name: programName, batchName, startDate, endDate } = value.program;
  const { place, issuedOn, signatoryName, signatoryTitle } = value.issuance;
  const payload: CertificatePayload = {
    officialNumber: value.officialNumber,
    recipient: { name, nim, institution, studyProgram },
    program: { name: programName, batchName, startDate, endDate },
    issuance: { place, issuedOn, signatoryName, signatoryTitle },
  };
  if (kind === 'magang') return payload;
  const grading = value.grading;
  if (
    !record(grading) ||
    !Array.isArray(grading.items) ||
    !grading.items.length ||
    !validScore(grading.totalMassiveScore)
  )
    return null;
  const items: NonNullable<CertificatePayload['grading']>['items'] = [];
  for (const item of grading.items as unknown[]) {
    if (!validSkill(item) || !record(item) || !validScore(item.score))
      return null;
    const { id, name, category, description, score } = item;
    items.push({ id, name, category, description, score });
  }
  if (new Set(items.map((item) => item.id)).size !== items.length) return null;
  return {
    ...payload,
    grading: { items, totalMassiveScore: grading.totalMassiveScore },
  };
}

export function buildCertificatePayload(
  kind: DocumentKind,
  officialNumber: string | null,
  metadata: OfficialMetadata | undefined,
  student:
    Pick<User, 'name' | 'nim' | 'institution' | 'studyProgram'> | undefined,
  grade: Grade | undefined,
): CertificatePayload | null {
  if (
    !metadataReady(kind, metadata) ||
    !metadata ||
    !validNumber(officialNumber) ||
    !student ||
    !filled(student.name) ||
    !filled(student.nim)
  )
    return null;
  const payload: CertificatePayload = {
    officialNumber,
    recipient: {
      name: student.name.trim(),
      nim: student.nim.trim(),
      institution: student.institution?.trim() || '',
      studyProgram: student.studyProgram?.trim() || '',
    },
    program: metadata.program,
    issuance: metadata.issuance[kind],
  };
  if (kind === 'magang') return safePayload(kind, payload);
  if (
    !grade ||
    !validScore(grade.totalMassiveScore) ||
    !grade.massiveItems.length
  )
    return null;
  const skillById = new Map(metadata.skills.map((skill) => [skill.id, skill]));
  const items: NonNullable<CertificatePayload['grading']>['items'] = [];
  const seen = new Set<string>();
  for (const item of grade.massiveItems) {
    if (
      seen.has(item.id) ||
      !item.hasScore ||
      item.phase !== 'Massive' ||
      !validScore(item.score)
    )
      return null;
    const skill = skillById.get(item.id);
    if (!skill) return null;
    seen.add(item.id);
    items.push({
      id: skill.id,
      name: skill.name,
      category: skill.category,
      description: skill.description,
      score: Math.round(item.score * 100) / 100,
    });
  }
  return safePayload(kind, {
    ...payload,
    grading: { items, totalMassiveScore: grade.totalMassiveScore },
  });
}

// These writes share the release transaction and its ordered class locks.
export async function publishCertificates(
  manager: EntityManager,
  classes: readonly Class[],
  students: readonly ReleaseStudent[],
  at: Date,
) {
  const repository = manager.getRepository(CertificateIssuance);
  const groups = new Map<string, Class[]>();
  for (const cls of classes) {
    const group = groups.get(cls.batchId) ?? [];
    group.push(cls);
    groups.set(cls.batchId, group);
  }
  const result: {
    batchId: string;
    documents: Record<DocumentKind, { ready: number; blocked: number }>;
  }[] = [];
  for (const [batchId, group] of groups) {
    const programId = group[0].programId;
    const scope = { batchId, programId };
    const classIds = new Set(group.map((cls) => cls.id));
    const roster = new Map(
      students
        .filter(
          (student) =>
            classIds.has(student.classId) && !student.documentExcluded,
        )
        .map((student) => [student.id, student]),
    );
    const documents = {
      kelulusan: { ready: 0, blocked: roster.size },
      magang: { ready: 0, blocked: roster.size },
    };
    result.push({ batchId, documents });
    const metadata = officialMetadata(batchId, programId);
    // No publication on top of a legacy/mixed active release. Withdraw first.
    if (
      !metadata ||
      group.some((cls) => cls.isCertificateReleased) ||
      !roster.size
    )
      continue;
    const records = await repository.find({ where: scope });
    const eligible = records.filter((row) => {
      const logbook = roster.get(row.studentId)?.logbookCompletionStatus;
      return (
        ['kelulusan', 'magang'].includes(row.kind) &&
        row.officialNumber &&
        logbook?.allAccepted &&
        logbook.month1Accepted
      );
    });
    const ids = [...new Set(eligible.map((row) => row.studentId))];
    if (!ids.length) continue;
    const users = await manager.getRepository(User).find({
      where: { id: In(ids) },
      select: {
        id: true,
        name: true,
        nim: true,
        institution: true,
        studyProgram: true,
      },
    });
    const recipients = new Map(users.map((student) => [student.id, student]));
    // Imported Massive rubric/competency scores have no batch FK. Any repeat
    // enrollment in this program makes attribution ambiguous for Kelulusan.
    const historical = await manager.getRepository(Enrollment).find({
      where: { studentId: In(ids), class: { programId } },
      relations: { class: true },
      select: { id: true, studentId: true, class: { id: true, batchId: true } },
    });
    const repeat = new Set(
      historical
        .filter((row) => !row.class || row.class.batchId !== batchId)
        .map((row) => row.studentId),
    );
    for (const row of eligible) {
      const grade = repeat.has(row.studentId)
        ? undefined
        : roster.get(row.studentId);
      const payload = buildCertificatePayload(
        row.kind,
        row.officialNumber,
        metadata,
        recipients.get(row.studentId),
        grade,
      );
      if (!payload) continue;
      const saved = await repository.update(
        { ...scope, studentId: row.studentId, kind: row.kind },
        {
          publication: { releasedAt: at.toISOString(), payload },
        },
      );
      if (saved.affected !== 1)
        throw new ConflictException({ code: 'CONCURRENT_CHANGE' });
      documents[row.kind].ready++;
      documents[row.kind].blocked--;
    }
  }
  return result;
}

export async function withdrawCertificates(
  manager: EntityManager,
  classes: readonly Class[],
) {
  const scopes = new Map(
    classes.map(({ batchId, programId }) => [batchId, { batchId, programId }]),
  );
  for (const scope of scopes.values()) {
    await manager
      .getRepository(CertificateIssuance)
      .update({ ...scope, publication: Not(IsNull()) }, { publication: null });
  }
}

function locked(lockReason: string) {
  return { locked: true as const, lockReason };
}
export function certificateDocuments(
  reason: string | null,
  cls: Pick<Class, 'batchId' | 'programId' | 'certificateReleasedAt'>,
  records: readonly CertificateIssuance[],
) {
  const docs = (kind: DocumentKind) => {
    if (reason) return locked(reason);
    const row = records.find((record) => record.kind === kind);
    if (!row?.officialNumber) return locked('NUMBER_NOT_SYNCED');
    if (!metadataReady(kind, officialMetadata(cls.batchId, cls.programId)))
      return locked('OFFICIAL_METADATA_UNAVAILABLE');
    const publication = row.publication;
    const payload = safePayload(kind, publication?.payload);
    if (
      !publication ||
      !payload ||
      cls.certificateReleasedAt?.toISOString() !== publication.releasedAt ||
      payload.officialNumber !== row.officialNumber
    )
      return locked('NOT_PUBLISHED');
    return { locked: false as const, lockReason: null, ...payload };
  };
  return { kelulusan: docs('kelulusan'), magang: docs('magang') };
}
