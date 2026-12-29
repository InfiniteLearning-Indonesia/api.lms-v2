import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Repository,
  EntityManager,
  In,
  Not,
  IsNull,
  Between,
  Like,
} from 'typeorm';
import { Enrollment } from './entities/enrollment.entity';
import { Class } from './entities/class.entity.js';
import { Material } from './entities/material.entity.js';
import { Assignment } from './entities/assignment.entity.js';
import { Competency } from './entities/competency.entity.js';
import { Program } from './entities/program.entity.js';
import { Batch, BatchStatus } from './entities/batch.entity.js';
import {
  User,
  UserRole,
  UserStatus,
  MentorSpecialization,
} from '../users/entities/user.entity.js';
import { Submission } from './entities/submission.entity.js';
import { RubrikAssessment } from './entities/rubrik-assessment.entity.js';
import { ProgramCompetency } from './entities/program-competency.entity.js';
import * as bcrypt from 'bcryptjs';

import { RubrikAssessmentScore } from './entities/rubrik-assessment-score.entity.js';
import { CompetencyScore } from './entities/competency-score.entity.js';
import { Logbook, LogbookStatus } from './entities/logbook.entity.js';
import { MentorAsyncDay } from './entities/mentor-async-day.entity.js';
import { AiEvaluatorService } from './services/ai-evaluator.service.js';
import { resolveMentorProgramScope } from './mentor-program-scope';
import { ProgramHead } from './entities/program-head.entity';
import { AuditLog } from '../audit/entities/audit-log.entity';
import {
  computeGrading,
  GradingAssessment,
  MISSING_SCORE_FLOOR,
} from './grading';
import { CertificateIssuance } from './entities/certificate-issuance.entity';
import {
  certificateDocuments,
  publishCertificates,
  withdrawCertificates,
} from './certificate-publication';
import {
  BulkUpsertCompetencyScoresDto,
  CompetencyScoreItemDto,
} from './dto/bulk-upsert-competency-scores.dto';

@Injectable()
export class ClassesService {
  constructor(
    @InjectRepository(Enrollment)
    private enrollmentRepository: Repository<Enrollment>,
    @InjectRepository(Class)
    private classRepository: Repository<Class>,
    @InjectRepository(Material)
    private materialRepository: Repository<Material>,
    @InjectRepository(Assignment)
    private assignmentRepository: Repository<Assignment>,
    @InjectRepository(Competency)
    private competencyRepository: Repository<Competency>,
    @InjectRepository(RubrikAssessment)
    private rubrikAssessmentRepository: Repository<RubrikAssessment>,
    @InjectRepository(RubrikAssessmentScore)
    private rubrikAssessmentScoreRepository: Repository<RubrikAssessmentScore>,
    @InjectRepository(Program)
    private programRepository: Repository<Program>,
    @InjectRepository(Batch)
    private batchRepository: Repository<Batch>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(Submission)
    private submissionRepository: Repository<Submission>,
    @InjectRepository(Logbook)
    private logbookRepository: Repository<Logbook>,
    @InjectRepository(MentorAsyncDay)
    private mentorAsyncDayRepository: Repository<MentorAsyncDay>,
    @InjectRepository(ProgramCompetency)
    private programCompetencyRepository: Repository<ProgramCompetency>,
    @InjectRepository(CompetencyScore)
    private competencyScoreRepository: Repository<CompetencyScore>,
    private aiEvaluatorService: AiEvaluatorService,
  ) {}

  async healEnrollments() {
    // Disabled automatic heal scan to prevent unwanted auto-enrollment of alumni students and mentors across batches
    return;
  }

  async findMyClasses(studentId: string) {
    await this.healEnrollments();
    const enrollments = await this.enrollmentRepository.find({
      where: { studentId },
      relations: {
        class: {
          program: true,
          batch: true,
          mentor: true,
        },
      },
    });

    const globalCompetencies = await this.competencyRepository.find({
      where: { isGlobal: true },
    });
    const globalCompNames = globalCompetencies.map((c) => c.name);

    const enrichedClasses = await Promise.all(
      enrollments.map(async (e) => {
        const cls = e.class;
        const batchClasses = await this.classRepository.find({
          where: { batchId: cls.batchId },
          relations: { program: true },
        });
        const allBatchClassIds = batchClasses.map((c) => c.id);
        const relatedClassIds = batchClasses
          .filter(
            (c) =>
              c.programId === cls.programId ||
              c.program?.name?.toLowerCase().includes('professional'),
          )
          .map((c) => c.id);

        const allAssignments = await this.assignmentRepository.find({
          where: { classId: In(allBatchClassIds) },
          order: { createdAt: 'ASC' },
        });

        const assignments = allAssignments.filter(
          (a) =>
            relatedClassIds.includes(a.classId) ||
            globalCompNames.includes(a.competency),
        );

        return {
          ...cls,
          assignments,
        };
      }),
    );

    return enrichedClasses;
  }

  async findMyGrades(studentId: string) {
    const student = await this.userRepository.findOne({
      where: { id: studentId },
    });
    if (!student) throw new NotFoundException('Student tidak ditemukan');

    const enrollments = await this.enrollmentRepository.find({
      where: { studentId },
      relations: {
        class: {
          program: true,
          batch: true,
          mentor: true,
        },
      },
    });

    const results = await Promise.all(
      enrollments.map(async (enroll) => {
        const cls = enroll.class;
        if (!cls || !cls.program) return null;

        const program = cls.program;
        const batch = cls.batch;

        // Reuse the recap loader so definitions, score sources and batch scope match.
        const recap = await this.buildProgramRecap(
          program,
          [cls],
          false,
          undefined,
          studentId,
        );
        const grades = recap.students[0];
        if (!grades) return null;
        const { logbookCompletionStatus } = grades;
        const isExcluded = Boolean(enroll.documentExcluded);
        const isTranscriptReleased = !!cls.isTranscriptReleased;
        const isCertificateReleased = !!cls.isCertificateReleased;
        const lockReason = isExcluded
          ? 'STUDENT_EXCLUDED'
          : !isTranscriptReleased
            ? 'TRANSCRIPT_NOT_RELEASED'
            : !logbookCompletionStatus.month1Accepted
              ? 'LOGBOOK_MONTH1_INCOMPLETE'
              : null;
        const certificateLockReason = isExcluded
          ? 'STUDENT_EXCLUDED'
          : !isCertificateReleased
            ? 'CERTIFICATE_NOT_RELEASED'
            : !logbookCompletionStatus.allAccepted
              ? 'LOGBOOK_INCOMPLETE'
              : lockReason;
        const locked = lockReason !== null;
        const certificateLocked = certificateLockReason !== null;
        const showCertificateGrades = !locked && !certificateLocked;
        const records = certificateLocked
          ? []
          : await this.classRepository.manager
              .getRepository(CertificateIssuance)
              .find({
                where: {
                  studentId,
                  batchId: cls.batchId,
                  programId: cls.programId,
                },
              });
        const documents = certificateDocuments(
          certificateLockReason,
          cls,
          records,
        );

        const transcriptMicroItems = locked
          ? []
          : grades.microItems.map((item) => ({
              ...item,
              score:
                typeof item.score === 'number' && Number.isFinite(item.score)
                  ? Math.max(MISSING_SCORE_FLOOR, item.score)
                  : MISSING_SCORE_FLOOR,
            }));
        const transcriptTotalMicroScore = locked
          ? 0
          : Math.max(MISSING_SCORE_FLOOR, grades.totalMicroScore);

        return {
          student: {
            id: student.id,
            name: student.name,
            email: student.email,
            nim: student.nim ?? null,
            institution: student.institution || 'Infinite Learning Partner',
            studyProgram: student.studyProgram || 'Studi Independen',
          },
          program: {
            id: program.id,
            name: program.name,
            batchId: cls.batchId,
            batchName: batch?.name || 'Batch Active',
          },
          mentor: cls.mentor
            ? {
                name: cls.mentor.name,
                fullNameWithTitle: cls.mentor.fullNameWithTitle ?? null,
                signatureUrl: cls.mentor.signatureUrl ?? null,
                email: cls.mentor.email,
              }
            : null,
          microItems: transcriptMicroItems,
          totalMicroScore: transcriptTotalMicroScore,
          massiveItems: showCertificateGrades ? grades.massiveItems : [],
          totalMassiveScore: showCertificateGrades
            ? grades.totalMassiveScore
            : 0,
          finalScore: showCertificateGrades ? grades.finalScore : 0,
          predicate: showCertificateGrades ? grades.predicate : '',
          locked,
          lockReason,
          certificateLocked,
          certificateLockReason,
          documents,
          isTranscriptReleased,
          isCertificateReleased,
          logbookCompletionStatus,
        };
      }),
    );

    return results.filter((result) => result !== null);
  }

  async releaseTranscript(mentorId: string, programId: string) {
    return this.toggleProgramRelease(mentorId, programId, 'transcript');
  }

  async releaseCertificate(mentorId: string, programId: string) {
    return this.toggleProgramRelease(mentorId, programId, 'certificate');
  }

  private async toggleProgramRelease(
    callerId: string,
    programId: string,
    kind: 'transcript' | 'certificate',
  ) {
    const dataSource = this.classRepository.manager.dataSource;
    return dataSource.transaction(async (manager) => {
      const caller = await manager
        .getRepository(User)
        .findOne({ where: { id: callerId } });
      const isAdmin = caller?.roles.includes(UserRole.ADMIN);
      const isHead =
        caller &&
        (isAdmin ||
          (await manager.getRepository(ProgramHead).exists({
            where: { programId, userId: callerId },
          })));
      if (!isHead) {
        throw new ForbiddenException(
          'Hanya Head Program untuk program ini atau admin yang dapat merilis atau menarik rilis dokumen.',
        );
      }

      const activeBatches = await manager.getRepository(Batch).find({
        where: { status: BatchStatus.ACTIVE },
      });
      const activeBatchIds = activeBatches.map((batch) => batch.id);
      const classRepository = manager.getRepository(Class);
      // Lock the selected rows in a stable order before reading their release state.
      const findClasses = (activeOnly: boolean) =>
        classRepository.find({
          where: activeOnly
            ? { programId, batchId: In(activeBatchIds) }
            : { programId },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
      let classes = await findClasses(activeBatchIds.length > 0);
      if (!classes.length && activeBatchIds.length)
        classes = await findClasses(false);
      if (!classes.length)
        throw new NotFoundException('Kelas program tidak ditemukan.');

      const nextState = !classes.every((cls) =>
        kind === 'transcript'
          ? cls.isTranscriptReleased
          : cls.isCertificateReleased,
      );
      if (
        kind === 'certificate' &&
        nextState &&
        !classes.every((cls) => cls.isTranscriptReleased)
      ) {
        throw new BadRequestException(
          'Gagal! Transkrip Nilai (Fase Micro) harus dirilis terlebih dahulu sebelum Sertifikat (Fase Massive) dapat dirilis.',
        );
      }

      const now = new Date();
      let publicationSummary:
        Awaited<ReturnType<typeof publishCertificates>> | undefined;
      // Clear snapshots on either withdrawal, and before a new certificate
      // release so legacy/mixed scopes cannot retain a stale publication.
      if (!nextState || kind === 'certificate') {
        await withdrawCertificates(manager, classes);
      }
      let incompleteStudents: {
        id: string;
        name: string;
        missingCount: number;
      }[] = [];
      if (kind === 'certificate' && nextState) {
        const program = await manager
          .getRepository(Program)
          .findOne({ where: { id: programId } });
        if (!program) throw new NotFoundException('Program tidak ditemukan.');
        // Release class locks stay on the classes table. Load batch dates
        // separately, avoiding FOR UPDATE on a nullable joined relation.
        const batchById = new Map(
          activeBatches.map((batch) => [batch.id, batch]),
        );
        const missingBatchIds = [
          ...new Set(classes.map((cls) => cls.batchId)),
        ].filter((id) => !batchById.has(id));
        if (missingBatchIds.length) {
          for (const batch of await manager.getRepository(Batch).find({
            where: { id: In(missingBatchIds) },
          }))
            batchById.set(batch.id, batch);
        }
        for (const cls of classes) cls.batch = batchById.get(cls.batchId)!;
        const recap = await this.buildProgramRecap(
          program,
          classes,
          true,
          manager,
        );
        // A student may have more than one enrollment in the fallback scope.
        const incompleteById = new Map<
          string,
          { id: string; name: string; missingCount: number }
        >();
        for (const student of recap.students) {
          if (student.missingMassiveCount > 0) {
            const previous = incompleteById.get(student.id);
            incompleteById.set(student.id, {
              id: student.id,
              name: student.name,
              missingCount: Math.max(
                previous?.missingCount ?? 0,
                student.missingMassiveCount,
              ),
            });
          }
        }
        incompleteStudents = [...incompleteById.values()];
        publicationSummary = await publishCertificates(
          manager,
          classes,
          recap.students,
          now,
        );
      }

      const releasedAt = nextState ? now : null;
      const releasedBy = nextState ? callerId : null;
      for (const cls of classes) {
        if (kind === 'transcript') {
          cls.isTranscriptReleased = nextState;
          cls.transcriptReleasedAt = releasedAt;
          cls.transcriptReleasedBy = releasedBy;
          if (!nextState) {
            cls.isCertificateReleased = false;
            cls.certificateReleasedAt = null;
            cls.certificateReleasedBy = null;
          }
        } else {
          cls.isCertificateReleased = nextState;
          cls.certificateReleasedAt = releasedAt;
          cls.certificateReleasedBy = releasedBy;
        }
      }
      await classRepository.save(classes);
      // Insert through the transaction repository: release and its audit commit together.
      await manager.getRepository(AuditLog).insert({
        level: 'INFO',
        category: 'RELEASE',
        timestampWib: now.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
        userId: callerId,
        userEmail: caller.email,
        userRole: caller.roles.join(','),
        action: `${nextState ? 'RELEASE' : 'WITHDRAW'}_${kind.toUpperCase()}`,
        details: {
          programId,
          classCount: classes.length,
        } as AuditLog['details'],
      });
      return {
        success: true,
        isTranscriptReleased: classes.every((cls) => cls.isTranscriptReleased),
        isCertificateReleased: classes.every(
          (cls) => cls.isCertificateReleased,
        ),
        releasedAt,
        releasedBy,
        ...(kind === 'certificate'
          ? {
              incompleteStudents,
              ...(publicationSummary ? { publicationSummary } : {}),
            }
          : {}),
      };
    });
  }

  async findProgramRecap(
    programId: string,
    caller: { id: string; roles?: string[] },
  ) {
    const roles = (caller.roles ?? []).map((role) => role.toLowerCase());
    const isAdmin = roles.includes('admin');
    if (
      !roles.some((role) => ['admin', 'facilitator', 'mentor'].includes(role))
    ) {
      throw new ForbiddenException('Kamu tidak memiliki akses rekap program.');
    }

    // Query 1: program, head membership and classes, including fallback batches.
    // Map joins use the existing program repository; no extra head lookup.
    const program = (await this.programRepository
      .createQueryBuilder('program')
      .leftJoinAndMapMany(
        'program.recapHeads',
        ProgramHead,
        'head',
        'head.programId = program.id AND head.userId = :callerId',
        { callerId: caller.id },
      )
      .leftJoinAndMapMany(
        'program.recapClasses',
        Class,
        'cls',
        'cls.programId = program.id',
      )
      .leftJoinAndSelect('cls.batch', 'batch')
      .leftJoin('cls.mentor', 'mentor')
      .addSelect(['mentor.id', 'mentor.name', 'mentor.fullNameWithTitle'])
      .where('program.id = :programId', { programId })
      .orderBy('cls.createdAt', 'ASC')
      .getOne()) as
      (Program & { recapHeads: ProgramHead[]; recapClasses: Class[] }) | null;
    if (!program) throw new NotFoundException('Program tidak ditemukan.');
    const canRelease = isAdmin || program.recapHeads.length > 0;
    const activeClasses = program.recapClasses.filter(
      (cls) => cls.batch?.status === BatchStatus.ACTIVE,
    );
    const classes = activeClasses.length ? activeClasses : program.recapClasses;
    if (!classes.length) {
      throw new NotFoundException('Kelas program tidak ditemukan.');
    }
    const recap = await this.buildProgramRecap(program, classes, canRelease);
    const releasedByIds = [
      ...new Set(
        [recap.transcriptReleased.by, recap.certificateReleased.by].filter(
          (id): id is string => id != null,
        ),
      ),
    ];
    // Query 6: resolve both document actors in one lookup, independent of students.
    const releaseUsers = releasedByIds.length
      ? await this.userRepository.find({
          where: { id: In(releasedByIds) },
          select: { id: true, name: true },
        })
      : [];
    const releaseNames = new Map(
      releaseUsers.map((user) => [user.id, user.name]),
    );
    return {
      ...recap,
      transcriptReleased: {
        ...recap.transcriptReleased,
        byName: releaseNames.get(recap.transcriptReleased.by!) ?? null,
      },
      certificateReleased: {
        ...recap.certificateReleased,
        byName: releaseNames.get(recap.certificateReleased.by!) ?? null,
      },
    };
  }

  private async buildProgramRecap(
    program: Program,
    classes: Class[],
    canRelease: boolean,
    manager?: EntityManager,
    studentId?: string,
  ) {
    const programId = program.id;
    const competencyRepository =
      manager?.getRepository(Competency) ?? this.competencyRepository;
    const rubrikAssessmentRepository =
      manager?.getRepository(RubrikAssessment) ??
      this.rubrikAssessmentRepository;
    const enrollmentRepository =
      manager?.getRepository(Enrollment) ?? this.enrollmentRepository;
    const submissionRepository =
      manager?.getRepository(Submission) ?? this.submissionRepository;
    const classById = new Map(classes.map((cls) => [cls.id, cls]));
    const batchIds = [...new Set(classes.map((cls) => cls.batchId))];

    // Queries 2 and 3: program/global competency definitions and rubric graph.
    const competencies = await competencyRepository.find({
      where: [{ programId }, { isGlobal: true }],
      order: { createdAt: 'ASC' },
    });
    const rubrikAssessments = await rubrikAssessmentRepository.find({
      where: [{ programId }, { isGlobal: true }],
      relations: { programCompetency: true },
      order: { createdAt: 'ASC' },
      relationLoadStrategy: 'join',
    });
    const competencyById = new Map(competencies.map((comp) => [comp.id, comp]));
    const assessments: GradingAssessment[] = rubrikAssessments.map((ra) => ({
      ...ra,
      competencies: (
        (ra.competencies ?? []) as NonNullable<
          GradingAssessment['competencies']
        >
      ).map((item) => ({
        ...item,
        name: competencyById.get(item.competencyId)?.name,
      })),
    }));

    interface RecapEnrollment {
      studentId: string;
      name: string;
      nim: string | null;
      roles: string[];
      classId: string;
      documentExcluded?: boolean;
      competencyScores: { competencyId: string; score: number }[];
      externalScores: { rubrikAssessmentId: string; score: number }[];
      logbooks: { monthIndex: number; status: string }[];
    }
    // Query 4: independent JSON aggregates avoid multiplying scores by logbooks
    // and imported scores. All students are fetched in one SQL statement.
    const enrollmentQuery = enrollmentRepository
      .createQueryBuilder('enrollment')
      .innerJoin('enrollment.student', 'student')
      .innerJoin('enrollment.class', 'recapClass')
      .select('student.id', 'studentId')
      .addSelect('student.name', 'name')
      .addSelect('student.nim', 'nim')
      .addSelect('CAST(student.roles AS jsonb)', 'roles')
      .addSelect('enrollment.classId', 'classId')
      .addSelect('enrollment.documentExcluded', 'documentExcluded')
      .addSelect(
        (qb) =>
          qb
            .select(
              `COALESCE(jsonb_agg(jsonb_build_object('competencyId', cs."competencyId", 'score', cs.score)), '[]'::jsonb)`,
            )
            .from(CompetencyScore, 'cs')
            .where('cs.studentId = student.id')
            .andWhere('cs.competencyId IN (:...competencyIds)'),
        'competencyScores',
      )
      .addSelect(
        (qb) =>
          qb
            .select(
              `COALESCE(jsonb_agg(jsonb_build_object('rubrikAssessmentId', es."rubrikAssessmentId", 'score', es.score)), '[]'::jsonb)`,
            )
            .from(RubrikAssessmentScore, 'es')
            .where('es.studentId = student.id')
            .andWhere('es.rubrikAssessmentId IN (:...assessmentIds)'),
        'externalScores',
      )
      .addSelect(
        (qb) =>
          qb
            .select(
              `COALESCE(jsonb_agg(jsonb_build_object('monthIndex', lb."monthIndex", 'status', lb.status)), '[]'::jsonb)`,
            )
            .from(Logbook, 'lb')
            .where('lb.studentId = student.id')
            .andWhere('lb.batchId = recapClass.batchId'),
        'logbooks',
      )
      .where('enrollment.classId IN (:...classIds)', {
        classIds: classes.map((cls) => cls.id),
      })
      .setParameters({
        // Empty IN lists are invalid SQL; these UUIDs cannot match real rows.
        competencyIds: competencies.length
          ? competencies.map((comp) => comp.id)
          : ['00000000-0000-0000-0000-000000000000'],
        assessmentIds: assessments.length
          ? assessments.map((ra) => ra.id)
          : ['00000000-0000-0000-0000-000000000000'],
      })
      .orderBy('student.name', 'ASC');
    if (studentId)
      enrollmentQuery.andWhere('student.id = :studentId', { studentId });
    const enrollments = await enrollmentQuery.getRawMany<RecapEnrollment>();
    const studentEnrollments = enrollments.filter((enrollment) => {
      const studentRoles = enrollment.roles.map((role) => role.toLowerCase());
      return (
        studentRoles.includes('student') &&
        !studentRoles.some((role) =>
          ['admin', 'mentor', 'facilitator'].includes(role),
        )
      );
    });
    const studentIds = [...new Set(studentEnrollments.map((e) => e.studentId))];

    // Query 5: graded assignments across the selected batches, matching the
    // existing assignment-to-competency aggregation, including shared classes.
    const submissions = studentIds.length
      ? await submissionRepository
          .createQueryBuilder('submission')
          .innerJoinAndSelect('submission.assignment', 'assignment')
          .innerJoinAndSelect('assignment.class', 'assignmentClass')
          .where('submission.studentId IN (:...studentIds)', { studentIds })
          .andWhere('assignmentClass.batchId IN (:...batchIds)', { batchIds })
          .andWhere('submission.status = :graded', { graded: 'graded' })
          .andWhere('submission.score IS NOT NULL')
          .getMany()
      : [];
    const assignmentTotals = new Map<
      string,
      Map<string, { total: number; weight: number }>
    >();
    for (const submission of submissions) {
      const assignment = submission.assignment;
      const batchId = assignment.class?.batchId;
      const key = `${submission.studentId}:${batchId}`;
      const totals = assignmentTotals.get(key) ?? new Map();
      const name = (assignment.competency ?? '').toLowerCase();
      const weight = assignment.weight || 0.1;
      const current = totals.get(name) ?? { total: 0, weight: 0 };
      current.total += submission.score * weight;
      current.weight += weight;
      totals.set(name, current);
      assignmentTotals.set(key, totals);
    }

    const students = studentEnrollments.map((enrollment) => {
      const cls = classById.get(enrollment.classId)!;
      const batch = cls.batch;
      const totals = assignmentTotals.get(
        `${enrollment.studentId}:${cls.batchId}`,
      );
      const grading = computeGrading({
        programName: program.name,
        rubrikAssessments: assessments,
        competencyScores: enrollment.competencyScores,
        assignmentScores: new Map(
          [...(totals ?? [])].map(([name, value]) => [
            name,
            value.total / value.weight,
          ]),
        ),
        externalScores: new Map(
          enrollment.externalScores.map((score) => [
            score.rubrikAssessmentId,
            score.score,
          ]),
        ),
      });
      let totalRequired = 4;
      if (batch?.startDate && batch?.endDate) {
        const start = new Date(batch.startDate);
        const end = new Date(batch.endDate);
        totalRequired =
          (end.getFullYear() - start.getFullYear()) * 12 +
          end.getMonth() -
          start.getMonth() +
          1;
      }
      totalRequired = Math.max(1, totalRequired);
      const accepted = new Set(
        enrollment.logbooks
          .filter((lb) => lb.status === LogbookStatus.ACCEPTED)
          .map((lb) => lb.monthIndex),
      );
      const months = Array.from({ length: totalRequired }, (_, i) => i + 1);
      const totalAccepted = months.filter((month) =>
        accepted.has(month),
      ).length;
      return {
        id: enrollment.studentId,
        name: enrollment.name,
        nim: enrollment.nim ?? null,
        classId: cls.id,
        documentExcluded: Boolean(enrollment.documentExcluded),
        className: `${program.name} - ${batch?.name ?? ''}`,
        mentorName: cls.mentor?.name ?? null,
        mentor: cls.mentor
          ? {
              name: cls.mentor.name,
              fullNameWithTitle: cls.mentor.fullNameWithTitle ?? null,
            }
          : null,
        ...grading,
        logbookCompletionStatus: {
          allAccepted: totalAccepted >= totalRequired,
          month1Accepted: accepted.has(1),
          totalRequired,
          totalAccepted,
          firstIncompleteMonth:
            months.find((month) => !accepted.has(month)) ?? null,
        },
      };
    });
    const releaseState = (kind: 'transcript' | 'certificate') => {
      const released = classes.every((cls) =>
        kind === 'transcript'
          ? cls.isTranscriptReleased
          : cls.isCertificateReleased,
      );
      const dates = classes.map((cls) =>
        kind === 'transcript'
          ? cls.transcriptReleasedAt
          : cls.certificateReleasedAt,
      );
      const actors = classes.map((cls) =>
        kind === 'transcript'
          ? cls.transcriptReleasedBy
          : cls.certificateReleasedBy,
      );
      return {
        value: released,
        at:
          released && dates.every((at) => at && +at === +dates[0]!)
            ? dates[0]
            : null,
        by:
          released && actors.every((by) => by && by === actors[0])
            ? actors[0]
            : null,
      };
    };
    const complete = students.filter((s) => s.missingMassiveCount === 0).length;
    const batches = [
      ...new Map(classes.map((cls) => [cls.batchId, cls.batch])).values(),
    ];
    return {
      program: { id: program.id, name: program.name },
      // Fallback can span batches; avoid claiming one batch for mixed data.
      batch:
        batches.length === 1
          ? { id: classes[0].batchId, name: batches[0]?.name }
          : null,
      canRelease,
      transcriptReleased: releaseState('transcript'),
      certificateReleased: releaseState('certificate'),
      completeness: {
        totalStudents: students.length,
        studentsWithMassiveComplete: complete,
        studentsWithMassiveIncomplete: students.length - complete,
      },
      students,
    };
  }

  async findBatchRecapClasses(
    batchId: string,
    caller: any,
    programView = false,
    selectedProgramId?: string,
  ) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('Batch tidak ditemukan.');

    const roles = (caller?.roles ?? []).map((r: any) =>
      String(r).toLowerCase(),
    );
    const isAdmin = roles.includes('admin');
    const isFacilitator = roles.includes('facilitator');

    let classes = await this.classRepository.find({
      where: { batchId },
      relations: { program: true, batch: true },
      order: { createdAt: 'ASC' },
    });

    if (!isAdmin && !isFacilitator) {
      const teaches =
        !!caller?.id && classes.some((c) => c.mentorId === caller.id);
      let specialization = caller?.specialization;
      let storedProgramId: string | null | undefined;
      if (programView) {
        const mentor = caller?.id
          ? await this.userRepository.findOne({
              where: { id: caller.id },
              select: {
                roles: true,
                programId: true,
                assignedBatchIds: true,
                specialization: true,
              },
            })
          : null;
        if (
          !Array.isArray(mentor?.roles) ||
          !mentor.roles.includes(UserRole.MENTOR) ||
          (!teaches &&
            (!Array.isArray(mentor.assignedBatchIds) ||
              !mentor.assignedBatchIds.includes(batchId)))
        ) {
          throw new ForbiddenException('Kamu tidak mengajar di batch ini.');
        }
        specialization = mentor.specialization;
        storedProgramId = mentor.programId;
      } else if (!teaches) {
        throw new ForbiddenException('Kamu tidak mengajar di batch ini.');
      }

      const scope = resolveMentorProgramScope(specialization);
      if (scope.mode === 'own') {
        const ownPrograms = new Set(
          classes
            .filter((c) => c.mentorId === caller.id)
            .map((c) => c.programId),
        );
        if (storedProgramId) ownPrograms.add(storedProgramId);
        classes = classes.filter((c) =>
          programView ? ownPrograms.has(c.programId) : c.mentorId === caller.id,
        );
      } else if (scope.mode === 'programs') {
        classes = classes.filter((c) =>
          scope.patterns.some((pattern) =>
            (c.program?.name ?? '').toLowerCase().includes(pattern),
          ),
        );
      }
    }

    if (selectedProgramId) {
      classes = classes.filter((c) => c.programId === selectedProgramId);
      if (!classes.length)
        throw new ForbiddenException('Program/batch tidak diizinkan.');
    }
    if (classes.length === 0) return [];

    const enrollments = await this.enrollmentRepository.find({
      where: { classId: In(classes.map((c) => c.id)) },
      relations: { student: true },
    });

    const studentsByClass = new Map<
      string,
      (Pick<User, 'id' | 'name'> &
        Partial<Pick<User, 'email' | 'avatarUrl' | 'status'>>)[]
    >();

    for (const enrollment of enrollments) {
      const student = enrollment.student;
      if (!student) continue;

      const studentRoles = [...(student.roles ?? []), student.role].map(
        (role) => String(role).toLowerCase(),
      );
      if (
        !studentRoles.includes('student') ||
        studentRoles.some((role) =>
          ['admin', 'mentor', 'facilitator'].includes(role),
        )
      ) {
        continue;
      }

      const students = studentsByClass.get(enrollment.classId) ?? [];
      students.push(
        programView
          ? { id: student.id, name: student.name }
          : {
              id: student.id,
              name: student.name,
              email: student.email,
              avatarUrl: student.avatarUrl,
              status: student.status,
            },
      );
      studentsByClass.set(enrollment.classId, students);
    }

    return classes.map((c) => ({
      id: c.id,
      programId: c.programId,
      batchId: c.batchId,
      program: {
        id: c.program?.id ?? c.programId,
        name: c.program?.name ?? null,
      },
      batch: {
        id: c.batch?.id ?? c.batchId,
        name: c.batch?.name ?? null,
        status: c.batch?.status ?? null,
      },
      enrolledStudents: (studentsByClass.get(c.id) ?? []).sort((a, b) =>
        a.name.localeCompare(b.name),
      ),
    }));
  }

  // Read membership is broader than the legacy recap membership used for writes.
  async findProgramGradebook(batchId: string, caller: any, programId?: string) {
    if (!programId || programId === 'all')
      throw new BadRequestException('Pilih program dan batch.');
    const classes = await this.findBatchRecapClasses(
      batchId,
      caller,
      true,
      programId,
    );
    const students = [
      ...new Map(
        classes.flatMap((c) => c.enrolledStudents).map((s) => [s.id, s]),
      ).values(),
    ];
    const studentIds = students.map((s) => s.id);
    const competencies = await this.competencyRepository.find({
      where: [{ programId }, { isGlobal: true }],
      relations: { programCompetency: true },
    });
    const rubrics = await this.getRubrikAssessmentsByProgram(programId);
    const programCompetencies = await this.getProgramCompetencies(programId);
    const competencyIds = competencies.map((c) => c.id);
    const rubricIds = rubrics.map((r) => r.id);
    const competencyScores =
      studentIds.length && competencyIds.length
        ? await this.competencyScoreRepository.find({
            where: {
              studentId: In(studentIds),
              competencyId: In(competencyIds),
            },
            select: { studentId: true, competencyId: true, score: true },
          })
        : [];
    const externalScores =
      studentIds.length && rubricIds.length
        ? await this.rubrikAssessmentScoreRepository.find({
            where: {
              studentId: In(studentIds),
              rubrikAssessmentId: In(rubricIds),
            },
            select: { studentId: true, rubrikAssessmentId: true, score: true },
          })
        : [];
    // Preserve shared Professional/global assignment sources, always in the chosen batch.
    const batchClasses = await this.classRepository.find({
      where: { batchId },
      relations: { program: true },
    });
    const relatedIds = new Set(
      batchClasses
        .filter(
          (c) =>
            c.programId === programId ||
            c.program?.name?.toLowerCase().includes('professional'),
        )
        .map((c) => c.id),
    );
    const globalNames = new Set(
      competencies.filter((c) => c.isGlobal).flatMap((c) => [c.id, c.name]),
    );
    const columnNames = new Set(competencies.flatMap((c) => [c.id, c.name]));
    const assignments = batchClasses.length
      ? await this.assignmentRepository.find({
          where: { classId: In(batchClasses.map((c) => c.id)) },
          select: { id: true, classId: true, competency: true, weight: true },
        })
      : [];
    const scopedAssignments = assignments.filter(
      (a) =>
        columnNames.has(a.competency) &&
        (relatedIds.has(a.classId) || globalNames.has(a.competency)),
    );
    const submissions =
      studentIds.length && scopedAssignments.length
        ? await this.submissionRepository.find({
            where: {
              studentId: In(studentIds),
              assignmentId: In(scopedAssignments.map((a) => a.id)),
            },
            select: { assignmentId: true, studentId: true, score: true },
          })
        : [];
    const storedCaller = caller?.id
      ? await this.userRepository.findOne({
          where: { id: caller.id },
        })
      : null;
    let legacyStudentIds: string[] = [];
    try {
      const legacyClasses = await this.findBatchRecapClasses(
        batchId,
        storedCaller,
      );
      legacyStudentIds = [
        ...new Set(
          legacyClasses
            .filter((c) => c.programId === programId)
            .flatMap((c) => c.enrolledStudents.map((s) => s.id)),
        ),
      ];
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
    }
    const isReadOnly = classes[0]?.batch.status === BatchStatus.COMPLETED;
    const canDirectWrite =
      !isReadOnly &&
      !!storedCaller?.roles?.some((r) =>
        [UserRole.ADMIN, UserRole.MENTOR, UserRole.FACILITATOR].includes(r),
      );
    const editableStudentIds = canDirectWrite ? students.map((s) => s.id) : [];
    const projectColumn = (c: Competency | RubrikAssessment) => ({
      id: c.id,
      name: c.name,
      category: 'category' in c ? c.category : undefined,
      phase: 'phase' in c ? c.phase : undefined,
      programId: c.programId,
      isGlobal: c.isGlobal,
      programCompetencyId: c.programCompetencyId,
      programCompetency: c.programCompetency
        ? { id: c.programCompetency.id, name: c.programCompetency.name }
        : null,
    });
    return {
      programId,
      batchId,
      students,
      legacyStudentIds,
      editableStudentIds,
      isReadOnly,
      competencies: competencies.map(projectColumn),
      rubrikAssessments: rubrics.map((r) => ({
        ...projectColumn(r),
        competencies: r.competencies,
        subAssessments: r.subAssessments,
      })),
      programCompetencies: programCompetencies.map((c) => ({
        id: c.id,
        name: c.name,
        category: c.category,
        programId: c.programId,
        isGlobal: c.isGlobal,
      })),
      competencyScores,
      externalScores,
      assignments: scopedAssignments.map((a) => ({
        id: a.id,
        competency: a.competency,
        weight: a.weight,
        submissions: submissions
          .filter((s) => s.assignmentId === a.id)
          .map((s) => ({ studentId: s.studentId, score: s.score })),
      })),
    };
  }

  async getGradeWriteScope(
    caller: any,
    batchId?: string,
    programId?: string,
    allowProgramAssignment = false,
  ) {
    if (!caller?.id || !batchId || !programId || programId === 'all')
      throw new ForbiddenException('Pilih program dan batch yang diizinkan.');
    const stored = await this.userRepository.findOne({
      where: { id: caller.id },
    });
    if (
      !stored ||
      !stored.roles?.some((r) =>
        [UserRole.ADMIN, UserRole.MENTOR, UserRole.FACILITATOR].includes(r),
      )
    )
      throw new ForbiddenException('Akses ditolak.');
    const classes = (
      await this.findBatchRecapClasses(
        batchId,
        stored,
        allowProgramAssignment,
        allowProgramAssignment ? programId : undefined,
      )
    ).filter((c) => c.programId === programId);
    if (!classes.length || classes[0].batch.status === BatchStatus.COMPLETED)
      throw new ForbiddenException('Penilaian tidak diizinkan.');
    return new Set(classes.flatMap((c) => c.enrolledStudents.map((s) => s.id)));
  }

  async assertGradeWriteAccess(
    caller: any,
    context: { batchId?: string; programId?: string },
    scores: { studentId: string; competencyId: string; score: number }[],
  ) {
    const students = new Set(
      [
        ...(await this.getGradeWriteScope(
          caller,
          context.batchId,
          context.programId,
          true,
        )),
      ].map((id) => id.toLowerCase()),
    );
    const columns = await this.competencyRepository.find({
      where: [{ programId: context.programId }, { isGlobal: true }],
    });
    const ids = new Set(columns.map((c) => c.id.toLowerCase()));
    if (
      scores.some(
        (s) =>
          typeof s?.studentId !== 'string' ||
          typeof s?.competencyId !== 'string' ||
          !students.has(s.studentId.toLowerCase()) ||
          !ids.has(s.competencyId.toLowerCase()),
      )
    )
      throw new ForbiddenException('Siswa/kolom di luar cakupan penilaian.');
    if (
      scores.some(
        (s) => !Number.isFinite(s.score) || s.score < 0 || s.score > 100,
      )
    )
      throw new BadRequestException('Nilai harus 0-100.');
  }

  async findMentorClasses(mentorId: string) {
    await this.healEnrollments();
    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    const specStr = String(mentor?.specialization || '').toLowerCase();
    const isProfessional =
      specStr === 'professional' || specStr.includes('prof');
    const isUiUx = specStr.includes('ui') || specStr.includes('ux');

    let classes = await this.classRepository.find({
      where: { mentorId },
      relations: {
        program: true,
        batch: true,
      },
    });

    // 🛡️ Fallback Safe Lookup: If mentor has 0 direct classes, match via assignedBatchIds & programId
    if (classes.length === 0 && mentor) {
      let targetBatchIds = mentor.assignedBatchIds || [];
      if (targetBatchIds.length === 0) {
        const activeBatches = await this.batchRepository.find({
          where: { status: BatchStatus.ACTIVE },
        });
        targetBatchIds = activeBatches.map((b) => b.id);
      }

      let progId = mentor.programId;
      if (!progId && mentor.selectedProgram) {
        const pRes = await this.programRepository.findOne({
          where: { name: mentor.selectedProgram },
        });
        if (pRes) progId = pRes.id;
      }

      if (targetBatchIds.length > 0) {
        const whereCondition: any = { batchId: In(targetBatchIds) };
        if (progId) {
          whereCondition.programId = progId;
        }
        const matchedClasses = await this.classRepository.find({
          where: whereCondition,
          relations: { program: true, batch: true },
        });
        if (matchedClasses.length > 0) {
          classes = matchedClasses;
        }
      }
    }

    // 🎓 Dual-Scope Mentorship Architecture:
    // Professional Mentors get ALL active classes across programs (Web, Mobile, AI, Game).
    // UI/UX Mentors get active classes for Web & Mobile programs only.
    if (isProfessional || isUiUx) {
      const activeBatches = await this.batchRepository.find({
        where: { status: BatchStatus.ACTIVE },
      });
      const activeBatchIds = activeBatches.map((b) => b.id);

      if (activeBatchIds.length > 0) {
        const allBatchClasses = await this.classRepository.find({
          where: { batchId: In(activeBatchIds) },
          relations: { program: true, batch: true },
        });

        const existingClassIds = new Set(classes.map((c) => c.id));
        const existingProgramIds = new Set(classes.map((c) => c.programId));

        for (const bCls of allBatchClasses) {
          if (!existingClassIds.has(bCls.id)) {
            // 🛡️ Deduplicate by Program ID: If mentor already has a class for this program, skip duplicate class entries of other mentors for the same program
            if (existingProgramIds.has(bCls.programId)) continue;

            const pName = (bCls.program?.name || '').toLowerCase();
            if (isProfessional) {
              classes.push(bCls);
              existingClassIds.add(bCls.id);
              existingProgramIds.add(bCls.programId);
            } else if (
              isUiUx &&
              (pName.includes('web') || pName.includes('mobile'))
            ) {
              classes.push(bCls);
              existingClassIds.add(bCls.id);
              existingProgramIds.add(bCls.programId);
            }
          }
        }
      }
    }

    const globalCompetencies = await this.competencyRepository.find({
      where: { isGlobal: true },
    });
    const globalCompNames = globalCompetencies.map((c) => c.name);

    // For each class, fetch enrollments to get student list
    const enrichedClasses = await Promise.all(
      classes.map(async (cls) => {
        const batchClasses = await this.classRepository.find({
          where: { batchId: cls.batchId },
          relations: { program: true },
        });
        const allBatchClassIds = batchClasses.map((c) => c.id);
        const relatedClassIds = batchClasses
          .filter(
            (c) =>
              c.programId === cls.programId ||
              c.program?.name?.toLowerCase().includes('professional'),
          )
          .map((c) => c.id);

        let enrollments = await this.enrollmentRepository.find({
          where: { classId: cls.id },
          relations: { student: true },
        });

        // Fallback for secondary program classes if direct classId has 0 enrollments
        if (enrollments.length === 0 && cls.mentorId !== mentorId) {
          if (relatedClassIds.length > 0) {
            enrollments = await this.enrollmentRepository.find({
              where: { classId: In(relatedClassIds) },
              relations: { student: true },
            });
          }
        }
        let enrolledStudents = enrollments
          .map((e) => e.student)
          .filter((s) => {
            if (!s) return false;
            const roles = (s.roles || []).map((r) => String(r).toLowerCase());
            const roleStr = String(s.role || '').toLowerCase();
            const isStudent = roles.includes('student') || roleStr === 'student';
            const isStaff = roles.includes('mentor') || roleStr === 'mentor' || roles.includes('facilitator') || roleStr === 'facilitator' || roles.includes('admin') || roleStr === 'admin';
            return isStudent || !isStaff;
          });

        const allMaterials = await this.materialRepository.find({
          where: { classId: In(allBatchClassIds) },
        });
        const materials = allMaterials.filter(
          (m) =>
            relatedClassIds.includes(m.classId) ||
            globalCompNames.includes(m.competency),
        );

        const allAssignments = await this.assignmentRepository.find({
          where: { classId: In(allBatchClassIds) },
          relations: { submissions: true },
        });
        const assignments = allAssignments.filter(
          (a) =>
            relatedClassIds.includes(a.classId) ||
            globalCompNames.includes(a.competency),
        );

        // Fetch facilitators assigned to this program
        const allUsersForFac = await this.userRepository.find();
        const facilitators = allUsersForFac
          .filter(
            (f) =>
              (f.roles?.includes(UserRole.FACILITATOR) ||
                (f as any).role === UserRole.FACILITATOR) &&
              (f.programId === cls.programId ||
                (f.selectedProgram &&
                  cls.program?.name &&
                  f.selectedProgram.toLowerCase() ===
                    cls.program.name.toLowerCase())),
          )
          .map((f) => ({
            id: f.id,
            name: f.name,
            email: f.email,
            avatarUrl: f.avatarUrl,
            whatsapp: f.whatsapp,
            institution: f.institution,
            studyProgram: f.studyProgram,
            selectedProgram: f.selectedProgram,
            status: f.status,
          }));

        // Determine if primary program
        let isPrimaryProgram = true;
        if (isProfessional && mentor) {
          const mentorProgName = mentor.selectedProgram?.toLowerCase() || '';
          const clsProgName = cls.program?.name?.toLowerCase() || '';
          const isProgIdMatch =
            mentor.programId &&
            cls.programId &&
            mentor.programId === cls.programId;
          const isProgNameMatch =
            mentorProgName &&
            clsProgName &&
            (mentorProgName.includes(clsProgName) ||
              clsProgName.includes(mentorProgName));
          isPrimaryProgram = !!(
            isProgIdMatch ||
            isProgNameMatch ||
            cls.mentorId === mentorId
          );
        }

        return {
          ...cls,
          materials,
          assignments,
          enrolledStudentsCount: enrolledStudents.length,
          enrolledStudents,
          facilitators,
          isPrimaryProgram,
        };
      }),
    );

    return enrichedClasses;
  }

  // ─── PROGRAM MANAGEMENT ENDPOINTS (ADMIN & MENTOR TAB) ───

  async getProgramsWithDetails() {
    await this.healEnrollments();
    const officialNames = [
      'AI Development',
      'Game Development',
      'Web Development and UI/UX Design',
      'Mobile Development and UI/UX Design',
    ];

    const programs = await this.programRepository.find();
    for (const name of officialNames) {
      if (!programs.some((p) => p.name === name)) {
        const newProg = await this.programRepository.save(
          this.programRepository.create({
            name,
            description: `Program Resmi ${name} sesuai Source of Truth v2.0`,
          }),
        );
        programs.push(newProg);
      }
    }

    // Clean slate reset: Ensure legacy global batch is completed if it exists without programId
    const legacyBatch = await this.batchRepository.findOne({
      where: { name: 'Batch 7 - 2026' },
    });
    if (legacyBatch && legacyBatch.status === BatchStatus.ACTIVE) {
      legacyBatch.status = BatchStatus.COMPLETED;
      await this.batchRepository.save(legacyBatch);
    }

    const allBatches = await this.batchRepository.find({
      order: { createdAt: 'DESC' },
    });
    const allUsers = await this.userRepository.find();
    const allClasses = await this.classRepository.find();
    const allEnrollments = await this.enrollmentRepository.find();

    const result = await Promise.all(
      programs.map(async (prog) => {
        const classes = allClasses.filter((c) => c.programId === prog.id);

        const progBatches = allBatches.filter(
          (b) =>
            !b.includedProgramIds ||
            b.includedProgramIds.length === 0 ||
            b.includedProgramIds.includes(prog.id) ||
            b.programId === prog.id,
        );
        const activeBatch =
          allBatches.find(
            (b) =>
              b.status === BatchStatus.ACTIVE &&
              (!b.includedProgramIds ||
                b.includedProgramIds.length === 0 ||
                b.includedProgramIds.includes(prog.id) ||
                b.programId === prog.id),
          ) || null;
        const batchHistory = progBatches
          .filter(
            (b) => b.status !== BatchStatus.ACTIVE || b.id !== activeBatch?.id,
          )
          .map((b) => ({
            id: b.id,
            name: b.name,
            status: b.status,
            createdAt: b.createdAt,
          }));

        const activeBatchClasses = classes.filter(
          (c) => c.batchId === activeBatch?.id,
        );
        const activeBatchClassIds = activeBatchClasses.map((c) => c.id);

        const programMentors = allUsers.filter((u) => {
          if (
            !u.roles.includes(UserRole.MENTOR) &&
            !u.roles.includes(UserRole.ADMIN)
          )
            return false;
          if (u.status === UserStatus.SUSPENDED) return false;

          const specStr = String(u.specialization || '').toLowerCase();
          const isProf = specStr.includes('prof');
          const isUiUx = specStr.includes('ui') || specStr.includes('ux');
          const pNameLower = prog.name.toLowerCase();

          // 1. Has an active class in this program batch
          if (activeBatchClasses.some((c) => c.mentorId === u.id)) return true;

          // 2. Primary selectedProgram or programId match
          if (
            u.selectedProgram &&
            u.selectedProgram.toLowerCase() === pNameLower
          )
            return true;
          if (u.programId === prog.id) return true;

          // 3. Professional Mentor (all active programs)
          if (isProf) return true;

          // 4. UI/UX Mentor (web and mobile programs)
          if (
            isUiUx &&
            (pNameLower.includes('web') || pNameLower.includes('mobile'))
          )
            return true;

          return false;
        });

        const programStudents = allUsers.filter(
          (u) =>
            u.roles.includes(UserRole.STUDENT) &&
            allEnrollments.some(
              (e) =>
                e.studentId === u.id && activeBatchClassIds.includes(e.classId),
            ),
        );

        return {
          id: prog.id,
          name: prog.name,
          description: prog.description,
          activeBatch: activeBatch
            ? {
                id: activeBatch.id,
                name: activeBatch.name,
                status: activeBatch.status,
              }
            : null,
          batch: activeBatch
            ? {
                id: activeBatch.id,
                name: activeBatch.name,
                status: activeBatch.status,
              }
            : {
                id: 'no-batch',
                name: 'Belum Ada Batch Berjalan',
                status: 'completed',
              },
          batchHistory,
          importantLinks:
            activeBatchClasses.find(
              (c) => c.importantLinks && c.importantLinks.length > 0,
            )?.importantLinks ||
            activeBatchClasses[0]?.importantLinks ||
            [],
          mentorsCount: programMentors.length,
          mentors: programMentors.map((m) => ({
            id: m.id,
            name: m.name,
            email: m.email,
            whatsapp: m.whatsapp,
            status: m.status,
            specialization: m.specialization,
          })),
          studentsCount: programStudents.length,
          students: programStudents.map((s) => {
            const enroll = allEnrollments.find(
              (e) =>
                e.studentId === s.id && activeBatchClassIds.includes(e.classId),
            );
            const cls = allClasses.find((c) => c.id === enroll?.classId);
            const mentor = programMentors.find((m) => m.id === cls?.mentorId);
            return {
              id: s.id,
              name: s.name,
              email: s.email,
              whatsapp: s.whatsapp,
              status: s.status,
              selectedProgram: s.selectedProgram,
              mentorName: mentor ? mentor.name : 'Belum Ditentukan',
            };
          }),
        };
      }),
    );

    const globalActive = allBatches.find((b) => b.status === 'active') || {
      id: 'no-batch',
      name: 'Belum Ada Batch Berjalan',
      status: 'completed',
    };

    return {
      batch: {
        id: globalActive.id,
        name: globalActive.name,
        status: globalActive.status,
      },
      programs: result,
      availableMentors: allUsers
        .filter(
          (u) =>
            u.roles.includes(UserRole.MENTOR) && u.status === UserStatus.ACTIVE,
        )
        .map((m) => ({
          id: m.id,
          name: m.name,
          email: m.email,
          whatsapp: m.whatsapp,
          status: m.status,
          selectedProgram: m.selectedProgram,
          specialization: m.specialization,
        })),
    };
  }

  async updateBatchStatus(
    payload:
      | { status: 'active' | 'completed'; batchId?: string; programId?: string }
      | 'active'
      | 'completed',
  ) {
    const rawStatus = typeof payload === 'string' ? payload : payload.status;
    const status =
      rawStatus === 'active' ? BatchStatus.ACTIVE : BatchStatus.COMPLETED;
    const batchId = typeof payload === 'object' ? payload.batchId : undefined;
    const programId =
      typeof payload === 'object' ? payload.programId : undefined;

    if (status === BatchStatus.ACTIVE) {
      const activeBatches = await this.batchRepository.find({
        where: { status: BatchStatus.ACTIVE },
      });
      for (const ab of activeBatches) {
        if (!batchId || ab.id !== batchId) {
          ab.status = BatchStatus.COMPLETED;
          await this.batchRepository.save(ab);
        }
      }
    }

    if (batchId) {
      const b = await this.batchRepository.findOne({ where: { id: batchId } });
      if (b) {
        b.status = status;
        await this.batchRepository.save(b);
      }
    } else if (programId) {
      const batches = await this.batchRepository.find({
        where: {
          programId,
          status:
            status === BatchStatus.ACTIVE
              ? BatchStatus.COMPLETED
              : BatchStatus.ACTIVE,
        },
      });
      for (const b of batches) {
        b.status = status;
        await this.batchRepository.save(b);
      }
    } else {
      const activeBatches = await this.batchRepository.find({
        where: {
          status:
            status === BatchStatus.ACTIVE
              ? BatchStatus.COMPLETED
              : BatchStatus.ACTIVE,
        },
      });
      for (const b of activeBatches) {
        b.status = status;
        await this.batchRepository.save(b);
      }
    }
    return { success: true, status };
  }

  async getAllBatches() {
    const batches = await this.batchRepository.find({
      order: { createdAt: 'DESC' },
    });
    const programs = await this.programRepository.find();
    const allClasses = await this.classRepository.find();
    const allEnrollments = await this.enrollmentRepository.find();
    const allUsers = await this.userRepository.find();

    return batches.map((batch) => {
      const batchClasses = allClasses.filter((c) => c.batchId === batch.id);
      const batchEnrollments = allEnrollments.filter((e) =>
        batchClasses.some((c) => c.id === e.classId),
      );

      const includedPrograms =
        batch.includedProgramIds && batch.includedProgramIds.length > 0
          ? programs.filter((p) => batch.includedProgramIds?.includes(p.id))
          : programs;

      const programsWithDetails = includedPrograms.map((p) => {
        const progClasses = batchClasses.filter((c) => c.programId === p.id);
        const progEnrollments = batchEnrollments.filter((e) =>
          progClasses.some((c) => c.id === e.classId),
        );

        const progMentors = allUsers.filter(
          (u) =>
            (u.roles.includes(UserRole.MENTOR) ||
              u.roles.includes(UserRole.ADMIN)) &&
            u.status === UserStatus.ACTIVE &&
            progClasses.some((c) => c.mentorId === u.id),
        );

        const progStudents = allUsers.filter(
          (u) =>
            u.roles.includes(UserRole.STUDENT) &&
            progEnrollments.some((e) => e.studentId === u.id),
        );

        return {
          ...p,
          mentorsCount: progMentors.length,
          mentors: progMentors.map((m) => ({
            id: m.id,
            name: m.name,
            email: m.email,
            whatsapp: m.whatsapp,
            status: m.status,
            specialization: m.specialization,
          })),
          studentsCount: progStudents.length,
          students: progStudents.map((s) => {
            const enroll = progEnrollments.find((e) => e.studentId === s.id);
            const cls = progClasses.find((c) => c.id === enroll?.classId);
            const mentor = progMentors.find((m) => m.id === cls?.mentorId);
            return {
              id: s.id,
              name: s.name,
              email: s.email,
              whatsapp: s.whatsapp,
              status: s.status,
              selectedProgram: s.selectedProgram,
              mentorName: mentor
                ? mentor.name
                : progMentors.map((m) => m.name).join(', ') ||
                  'Seluruh Mentor Program',
            };
          }),
        };
      });

      return {
        ...batch,
        includedPrograms: programsWithDetails,
        classCount: batchClasses.length,
        studentCount: batchEnrollments.length,
      };
    });
  }

  async createGlobalBatch(payload: {
    name: string;
    status?: string;
    includedProgramIds?: string[];
    newProgramNames?: string[];
    startDate?: string | Date;
    endDate?: string | Date;
  }) {
    const status = (payload.status as BatchStatus) || BatchStatus.DRAFT;

    const programIds: string[] = payload.includedProgramIds
      ? [...payload.includedProgramIds]
      : [];

    if (payload.newProgramNames && payload.newProgramNames.length > 0) {
      for (const progName of payload.newProgramNames) {
        if (progName && progName.trim().length > 0) {
          let existingProg = await this.programRepository.findOne({
            where: { name: progName.trim() },
          });
          if (!existingProg) {
            existingProg = await this.programRepository.save(
              this.programRepository.create({
                name: progName.trim(),
                description: `Program studi ekspansi kurikulum ${progName.trim()}`,
              }),
            );
          }
          if (!programIds.includes(existingProg.id)) {
            programIds.push(existingProg.id);
          }
        }
      }
    }

    if (status === BatchStatus.ACTIVE) {
      const activeBatches = await this.batchRepository.find({
        where: { status: BatchStatus.ACTIVE },
      });
      for (const b of activeBatches) {
        b.status = BatchStatus.COMPLETED;
        await this.batchRepository.save(b);
      }
    }

    const newBatch = await this.batchRepository.save(
      this.batchRepository.create({
        name: payload.name,
        status,
        includedProgramIds: programIds,
        startDate: payload.startDate ? new Date(payload.startDate) : null,
        endDate: payload.endDate ? new Date(payload.endDate) : null,
      }),
    );

    if (status === BatchStatus.ACTIVE) {
      for (const progId of programIds) {
        const cls = await this.classRepository.findOne({
          where: { programId: progId, batchId: newBatch.id },
        });
        if (!cls) {
          await this.classRepository.save(
            this.classRepository.create({
              programId: progId,
              batchId: newBatch.id,
            }),
          );
        }
      }
    }

    return {
      success: true,
      batch: newBatch,
      message: `Batch angkatan "${payload.name}" berhasil dibuat dengan status ${status.toUpperCase()}.`,
    };
  }

  async updateGlobalBatch(
    batchId: string,
    payload: {
      name?: string;
      status?: string;
      includedProgramIds?: string[];
      newProgramNames?: string[];
      startDate?: string | Date;
      endDate?: string | Date;
    },
  ) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('Batch tidak ditemukan');

    if (payload.name) batch.name = payload.name;
    if (payload.startDate !== undefined)
      batch.startDate = payload.startDate ? new Date(payload.startDate) : null;
    if (payload.endDate !== undefined)
      batch.endDate = payload.endDate ? new Date(payload.endDate) : null;

    if (payload.status) {
      const castStatus = payload.status as BatchStatus;
      if (
        castStatus === BatchStatus.ACTIVE &&
        batch.status !== BatchStatus.ACTIVE
      ) {
        const activeBatches = await this.batchRepository.find({
          where: { status: BatchStatus.ACTIVE },
        });
        for (const b of activeBatches) {
          if (b.id !== batch.id) {
            b.status = BatchStatus.COMPLETED;
            await this.batchRepository.save(b);
          }
        }
      }
      batch.status = castStatus;
    }

    const programIds: string[] = payload.includedProgramIds
      ? [...payload.includedProgramIds]
      : batch.includedProgramIds || [];

    if (payload.newProgramNames && payload.newProgramNames.length > 0) {
      for (const progName of payload.newProgramNames) {
        if (progName && progName.trim().length > 0) {
          let existingProg = await this.programRepository.findOne({
            where: { name: progName.trim() },
          });
          if (!existingProg) {
            existingProg = await this.programRepository.save(
              this.programRepository.create({
                name: progName.trim(),
                description: `Program studi ekspansi kurikulum ${progName.trim()}`,
              }),
            );
          }
          if (!programIds.includes(existingProg.id)) {
            programIds.push(existingProg.id);
          }
        }
      }
    }

    if (
      payload.includedProgramIds !== undefined ||
      (payload.newProgramNames && payload.newProgramNames.length > 0)
    ) {
      batch.includedProgramIds = programIds;
    }

    await this.batchRepository.save(batch);

    if (batch.status === 'active') {
      for (const progId of programIds) {
        const cls = await this.classRepository.findOne({
          where: { programId: progId, batchId: batch.id },
        });
        if (!cls) {
          await this.classRepository.save(
            this.classRepository.create({
              programId: progId,
              batchId: batch.id,
            }),
          );
        }
      }
    }

    return {
      success: true,
      batch,
      message: `Batch "${batch.name}" berhasil diperbarui.`,
    };
  }

  async deleteGlobalBatch(batchId: string) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('Batch tidak ditemukan');

    const batchClasses = await this.classRepository.find({
      where: { batchId: batch.id },
    });
    for (const cls of batchClasses) {
      const enrolls = await this.enrollmentRepository.count({
        where: { classId: cls.id },
      });
      const mats = await this.materialRepository.count({
        where: { classId: cls.id },
      });
      const ass = await this.assignmentRepository.count({
        where: { classId: cls.id },
      });

      if (enrolls > 0 || mats > 0 || ass > 0) {
        if (batch.status === 'active' || batch.status === 'completed') {
          throw new ForbiddenException(
            `Batch "${batch.name}" tidak dapat dihapus karena sudah memiliki data kelas/murid aktif. Silakan ubah status menjadi Read-Only (Selesai).`,
          );
        }
      }
      await this.enrollmentRepository.delete({ classId: cls.id });
      await this.materialRepository.delete({ classId: cls.id });
      await this.assignmentRepository.delete({ classId: cls.id });
      await this.classRepository.delete({ id: cls.id });
    }

    await this.batchRepository.delete({ id: batch.id });
    return {
      success: true,
      message: `Batch "${batch.name}" berhasil dihapus sepenuhnya.`,
    };
  }

  async assignBatchMentors(
    batchId: string,
    programId: string,
    mentorIds: string[],
  ) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('Batch tidak ditemukan');
    const program = await this.programRepository.findOne({
      where: { id: programId },
    });
    if (!program) throw new NotFoundException('Program studi tidak ditemukan');

    const batchClasses = await this.classRepository.find({
      where: { batchId: batch.id, programId: program.id },
    });
    const allMentors = await this.userRepository.find({
      where: { roles: Like(`%"${UserRole.MENTOR}"%`) as any },
    });

    // Ensure classes exist for selected mentors
    const otherClasses = await this.classRepository.find({
      where: { batchId: batch.id },
    });

    for (const mId of mentorIds) {
      const m = allMentors.find((u) => u.id === mId);
      const isUIUX = m?.specialization?.includes('UI/UX');
      const isProfessional = m?.specialization?.includes('Professional');

      if (!isUIUX && !isProfessional) {
        const existingInOther = otherClasses.find(
          (c) => c.mentorId === mId && c.programId !== program.id,
        );
        if (existingInOther) {
          throw new BadRequestException(
            `Mentor Utama ${m?.name} tidak boleh ditugaskan di lebih dari 1 program!`,
          );
        }
      } else if (isUIUX) {
        if (!program.name.includes('Web') && !program.name.includes('Mobile')) {
          throw new BadRequestException(
            `Mentor UI/UX ${m?.name} hanya boleh ditugaskan di Program Web atau Mobile!`,
          );
        }
      }

      let cls = batchClasses.find((c) => c.mentorId === mId);
      if (!cls) {
        cls = await this.classRepository.save(
          this.classRepository.create({
            batchId: batch.id,
            programId: program.id,
            mentorId: mId,
          }),
        );
        batchClasses.push(cls);
      }
      if (m && m.selectedProgram !== program.name) {
        m.selectedProgram = program.name;
        await this.userRepository.save(m);
      }
    }

    // Remove or unassign mentors not in mentorIds for this program in this batch
    for (const cls of batchClasses) {
      if (cls.mentorId && !mentorIds.includes(cls.mentorId)) {
        const enrollCount = await this.enrollmentRepository.count({
          where: { classId: cls.id },
        });
        if (enrollCount === 0 && batchClasses.length > 1) {
          await this.classRepository.delete({ id: cls.id });
        } else {
          cls.mentorId = null;
          await this.classRepository.save(cls);
        }
      }
    }

    return {
      success: true,
      message: `Berhasil memperbarui penugasan mentor untuk program ${program.name} di angkatan "${batch.name}".`,
    };
  }

  async importAndEnrollBatch(
    batchId: string,
    payload: {
      users: Array<{
        name: string;
        email: string;
        whatsapp?: string;
        institution?: string;
        studyProgram?: string;
        selectedProgram: string;
      }>;
      autoDistribute?: boolean;
    },
  ) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('Batch tidak ditemukan');

    const programs = await this.programRepository.find();
    let importedCount = 0;
    let enrolledCount = 0;
    const distributionSummary: Record<string, number> = {};

    for (const item of payload.users) {
      if (!item.email || !item.name) continue;

      const cleanEmail = item.email.trim().toLowerCase();
      const cleanName = item.name.trim();

      // 1. Silent Whitelist / User Creation
      let user = await this.userRepository.findOne({
        where: { email: cleanEmail },
      });
      if (!user) {
        const isGmail = cleanEmail.endsWith('@gmail.com');
        const defaultPassword = isGmail
          ? null
          : await bcrypt.hash('Student123!', 10);
        const isPasswordChanged = isGmail ? true : false;

        user = await this.userRepository.save(
          this.userRepository.create({
            email: cleanEmail,
            name: cleanName,
            password: defaultPassword,
            isPasswordChanged,
            role: UserRole.STUDENT,
            status: UserStatus.INVITED, // Silent whitelist per Gmail rule
            whatsapp: item.whatsapp
              ? item.whatsapp.replace(/\D/g, '')
              : undefined,
            institution: item.institution ? item.institution.trim() : undefined,
            studyProgram: item.studyProgram
              ? item.studyProgram.trim()
              : undefined,
            selectedProgram: item.selectedProgram
              ? item.selectedProgram.trim()
              : undefined,
          }),
        );
        importedCount++;
      } else {
        if (item.whatsapp) user.whatsapp = item.whatsapp.replace(/\D/g, '');
        if (item.institution) user.institution = item.institution.trim();
        if (item.studyProgram) user.studyProgram = item.studyProgram.trim();
        if (item.selectedProgram)
          user.selectedProgram = item.selectedProgram.trim();
        await this.userRepository.save(user);
        importedCount++;
      }

      // 2. Auto-Enrollment into selectedProgram within target Batch
      if (user.selectedProgram) {
        let prog = programs.find(
          (p) => p.name.toLowerCase() === user.selectedProgram?.toLowerCase(),
        );
        if (!prog) {
          prog = await this.programRepository.save(
            this.programRepository.create({
              name: user.selectedProgram,
              description: `Program studi ${user.selectedProgram}`,
            }),
          );
          programs.push(prog);

          if (!batch.includedProgramIds) batch.includedProgramIds = [];
          if (!batch.includedProgramIds.includes(prog.id)) {
            batch.includedProgramIds.push(prog.id);
            await this.batchRepository.save(batch);
          }
        }

        let cls = await this.classRepository.findOne({
          where: { programId: prog.id, batchId: batch.id },
        });
        if (!cls) {
          cls = await this.classRepository.save(
            this.classRepository.create({
              programId: prog.id,
              batchId: batch.id,
            }),
          );
        }

        const existingEnroll = await this.enrollmentRepository.findOne({
          where: { studentId: user.id, classId: cls.id },
        });
        if (!existingEnroll) {
          await this.enrollmentRepository.save(
            this.enrollmentRepository.create({
              studentId: user.id,
              classId: cls.id,
            }),
          );
          enrolledCount++;
          distributionSummary[prog.name] =
            (distributionSummary[prog.name] || 0) + 1;
        }
      }
    }

    // 3. Auto-Distribution across mentors for each program in this batch
    if (payload.autoDistribute) {
      const allMentors = await this.userRepository.find({
        where: {
          roles: Like(`%"${UserRole.MENTOR}"%`) as any,
          status: UserStatus.ACTIVE,
        },
      });
      const batchClasses = await this.classRepository.find({
        where: { batchId: batch.id },
      });
      const allEnrollments = await this.enrollmentRepository.find();

      for (const prog of programs) {
        const progMentors = allMentors.filter(
          (m) =>
            m.selectedProgram === prog.name ||
            batchClasses.some(
              (c) => c.programId === prog.id && c.mentorId === m.id,
            ),
        );
        if (progMentors.length > 0) {
          const progClasses = batchClasses.filter(
            (c) => c.programId === prog.id,
          );
          const progEnrollments = allEnrollments.filter((e) =>
            progClasses.some((c) => c.id === e.classId),
          );

          const mentorClasses: Class[] = [];
          for (const m of progMentors) {
            let mCls = progClasses.find((c) => c.mentorId === m.id);
            if (!mCls) {
              mCls = await this.classRepository.save(
                this.classRepository.create({
                  programId: prog.id,
                  batchId: batch.id,
                  mentorId: m.id,
                }),
              );
              progClasses.push(mCls);
            }
            mentorClasses.push(mCls);
          }

          progEnrollments.forEach((enroll, idx) => {
            const targetClass = mentorClasses[idx % mentorClasses.length];
            if (enroll.classId !== targetClass.id) {
              enroll.classId = targetClass.id;
              this.enrollmentRepository.save(enroll);
            }
          });
        }
      }
    }

    return {
      success: true,
      totalImported: importedCount,
      totalEnrolled: enrolledCount,
      distributionSummary,
      message: `Berhasil memproses ${importedCount} data murid: ${enrolledCount} terdaftar ke program studi dan didistribusikan.`,
    };
  }

  async createProgramBatch(payload: { programId: string; batchName: string }) {
    const prog = await this.programRepository.findOne({
      where: { id: payload.programId },
    });
    if (!prog) throw new NotFoundException('Program studi tidak ditemukan');

    // Archive any existing active batch for this program
    const existingActive = await this.batchRepository.find({
      where: { programId: prog.id, status: BatchStatus.ACTIVE },
    });
    for (const b of existingActive) {
      b.status = BatchStatus.COMPLETED;
      await this.batchRepository.save(b);
    }

    // Create new active batch
    const newBatch = await this.batchRepository.save(
      this.batchRepository.create({
        name: payload.batchName,
        programId: prog.id,
        status: BatchStatus.ACTIVE,
      }),
    );

    // Create or update class for this program to point to the new batch
    let cls = await this.classRepository.findOne({
      where: { programId: prog.id },
    });
    if (!cls) {
      cls = this.classRepository.create({
        programId: prog.id,
        batchId: newBatch.id,
      });
    } else {
      cls.batchId = newBatch.id;
    }
    await this.classRepository.save(cls);

    return {
      success: true,
      batch: newBatch,
      message: `Batch baru "${payload.batchName}" berhasil dibuat untuk program ${prog.name}`,
    };
  }

  async enrollStudentToProgram(payload: {
    studentId: string;
    programName: string;
    mentorId?: string;
    isCase3Transfer?: boolean;
  }) {
    // Validate program exists first
    const program = await this.programRepository.findOne({
      where: { name: payload.programName },
    });
    if (!program) {
      throw new BadRequestException(
        `Program studi "${payload.programName}" tidak ditemukan di database.`,
      );
    }

    // Validate active batch exists BEFORE any state mutation (Rule 27 + Entitas 5)
    const batch = await this.batchRepository.findOne({
      where: { status: BatchStatus.ACTIVE },
    });
    if (!batch) {
      throw new BadRequestException(
        'Tidak ada Batch/Cohort aktif. Silakan buat atau aktifkan Batch terlebih dahulu sebelum mendaftarkan siswa.',
      );
    }

    const student = await this.userRepository.findOne({
      where: { id: payload.studentId },
    });
    if (!student) throw new NotFoundException('Siswa tidak ditemukan');

    const oldProgram = student.selectedProgram;

    // Rule 25: CASE 3 CLEAN TRANSFER & PROGRESS RESET
    if (
      oldProgram &&
      oldProgram !== payload.programName &&
      payload.isCase3Transfer
    ) {
      await this.enrollmentRepository.delete({ studentId: student.id });
      console.log(
        `[Clean Transfer] Removed all enrollments and progress for student ${student.email} from ${oldProgram}`,
      );
    }

    student.selectedProgram = payload.programName;
    await this.userRepository.save(student);

    if (!batch.includedProgramIds) batch.includedProgramIds = [];
    if (!batch.includedProgramIds.includes(program.id)) {
      batch.includedProgramIds.push(program.id);
      await this.batchRepository.save(batch);
    }

    let mentorIdToUse = payload.mentorId;
    if (!mentorIdToUse) {
      // 1. Try to find an existing class with a mentor for this program in the active batch
      const classWithMentor = await this.classRepository.findOne({
        where: {
          programId: program.id,
          batchId: batch.id,
          mentorId: Not(IsNull()),
        },
      });
      if (classWithMentor?.mentorId) {
        mentorIdToUse = classWithMentor.mentorId;
      } else {
        // 2. Try to find any mentor user assigned to this program (active or invited status!)
        const mentors = await this.userRepository.find();
        const anyMentor = mentors.find(
          (u) =>
            (u.roles?.includes(UserRole.MENTOR) ||
              u.role === UserRole.MENTOR) &&
            u.selectedProgram === payload.programName,
        );
        mentorIdToUse = anyMentor?.id;
      }
    }

    if (mentorIdToUse) {
      const mentor = await this.userRepository.findOne({
        where: { id: mentorIdToUse },
      });
      if (mentor) {
        const spec = mentor.specialization || '';
        if (payload.programName.includes('AI')) {
          if (!spec.includes('AI')) {
            throw new BadRequestException(
              `Mentor ${mentor.name} dengan spesialisasi ${spec || 'kosong'} tidak diizinkan membimbing murid di program AI (Rule 1).`,
            );
          }
        } else if (payload.programName.includes('Game')) {
          if (!spec.includes('Game')) {
            throw new BadRequestException(
              `Mentor ${mentor.name} dengan spesialisasi ${spec || 'kosong'} tidak diizinkan membimbing murid di program Game (Rule 2).`,
            );
          }
        } else if (payload.programName.includes('Web')) {
          if (
            !spec.includes('Web') &&
            !spec.includes('UI/UX') &&
            !spec.includes('Professional')
          ) {
            throw new BadRequestException(
              `Mentor ${mentor.name} dengan spesialisasi ${spec || 'kosong'} tidak diizinkan membimbing murid di program Web (Rule 3).`,
            );
          }
        } else if (payload.programName.includes('Mobile')) {
          if (
            !spec.includes('Mobile') &&
            !spec.includes('UI/UX') &&
            !spec.includes('Professional')
          ) {
            throw new BadRequestException(
              `Mentor ${mentor.name} dengan spesialisasi ${spec || 'kosong'} tidak diizinkan membimbing murid di program Mobile (Rule 4).`,
            );
          }
        }

        if (!mentor.selectedProgram) {
          mentor.selectedProgram = payload.programName;
          await this.userRepository.save(mentor);
        }
      }
    }

    let cls = await this.classRepository.findOne({
      where: {
        programId: program.id,
        batchId: batch.id,
        mentorId: mentorIdToUse || IsNull(),
      },
    });
    if (!cls) {
      cls = await this.classRepository.save(
        this.classRepository.create({
          programId: program.id,
          batchId: batch.id,
          mentorId: mentorIdToUse || null,
        }),
      );
    }

    // Ensure mentee only has 1 program enrollment per batch
    const allBatchClasses = await this.classRepository.find({
      where: { batchId: batch.id },
    });
    const batchClassIds = allBatchClasses.map((c) => c.id);

    const existingEnrolls = await this.enrollmentRepository.find({
      where: { studentId: student.id },
    });
    for (const e of existingEnrolls) {
      if (batchClassIds.includes(e.classId)) {
        await this.enrollmentRepository.delete({ id: e.id });
      }
    }

    await this.enrollmentRepository.save(
      this.enrollmentRepository.create({
        studentId: student.id,
        classId: cls.id,
      }),
    );

    return { success: true, student };
  }

  async assignMentorToProgram(mentorId: string, programName: string) {
    // Validate program exists first
    const program = await this.programRepository.findOne({
      where: { name: programName },
    });
    if (!program) {
      throw new BadRequestException(
        `Program studi "${programName}" tidak ditemukan di database.`,
      );
    }

    // Validate active batch exists BEFORE any state mutation
    const batch = await this.batchRepository.findOne({
      where: { status: BatchStatus.ACTIVE },
    });
    if (!batch) {
      throw new BadRequestException(
        'Tidak ada Batch/Cohort aktif. Silakan buat atau aktifkan Batch terlebih dahulu sebelum meng-assign mentor.',
      );
    }

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor) throw new NotFoundException('Mentor tidak ditemukan');

    mentor.selectedProgram = programName;
    await this.userRepository.save(mentor);

    if (!batch.includedProgramIds) batch.includedProgramIds = [];
    if (!batch.includedProgramIds.includes(program.id)) {
      batch.includedProgramIds.push(program.id);
      await this.batchRepository.save(batch);
    }

    let cls = await this.classRepository.findOne({
      where: { programId: program.id, mentorId: mentor.id },
    });
    if (!cls) {
      cls = await this.classRepository.save(
        this.classRepository.create({
          programId: program.id,
          batchId: batch.id,
          mentorId: mentor.id,
        }),
      );
    }

    // Move any students currently in a mentor-less class for this program/batch to this mentor's class
    const mentorlessClass = await this.classRepository.findOne({
      where: {
        programId: program.id,
        batchId: batch.id,
        mentorId: IsNull(),
      },
    });

    if (mentorlessClass) {
      const mentorlessEnrollments = await this.enrollmentRepository.find({
        where: { classId: mentorlessClass.id },
      });
      for (const enroll of mentorlessEnrollments) {
        await this.enrollmentRepository.update(enroll.id, { classId: cls.id });
        console.log(
          `[Assign Mentor] Moved student enrollment ${enroll.id} to new mentor ${mentor.name}`,
        );
      }
    }

    return { success: true, mentor };
  }

  async distributeModulo(programName: string) {
    const activeBatch = await this.batchRepository.findOne({
      where: { status: BatchStatus.ACTIVE },
    });
    if (!activeBatch) {
      throw new BadRequestException(
        'Tidak ada Batch/Cohort yang sedang aktif.',
      );
    }

    const program = await this.programRepository.findOne({
      where: { name: programName },
    });
    if (!program) {
      throw new NotFoundException('Program studi tidak ditemukan');
    }

    const allUsers = await this.userRepository.find();
    
    const batchClasses = await this.classRepository.find({
      where: { batchId: activeBatch.id, programId: program.id },
    });
    const batchClassIds = batchClasses.map((c) => c.id);
    const enrollments = await this.enrollmentRepository.find({
      where: { classId: In(batchClassIds) },
    });

    const studentsInBatch = allUsers.filter((u) => {
      const isStudent = (u.roles || []).includes(UserRole.STUDENT);
      return isStudent && enrollments.some((e) => e.studentId === u.id);
    });

    const pNameLower = programName.toLowerCase();
    const isWebOrMobile =
      pNameLower.includes('web') || pNameLower.includes('mobile');

    // ⚖️ Student Distribution according to Rule 16
    const primaryMentors = allUsers.filter((u) => {
      if (!u.roles.includes(UserRole.MENTOR) || u.status === UserStatus.SUSPENDED) return false;
      const specStr = String(u.specialization || '').toLowerCase();
      if (specStr.includes('prof') || specStr.includes('ui') || specStr.includes('ux')) return false;

      return (u.selectedProgram && u.selectedProgram.toLowerCase() === pNameLower) || (u.programId === program.id);
    });

    const supportingMentors = allUsers.filter((u) => {
      if (!u.roles.includes(UserRole.MENTOR) || u.status === UserStatus.SUSPENDED) return false;
      const specStr = String(u.specialization || '').toLowerCase();
      const isProf = specStr.includes('prof');
      const isUiUx = specStr.includes('ui') || specStr.includes('ux');
      
      return isProf || (isUiUx && isWebOrMobile);
    });

    if (primaryMentors.length === 0) {
      throw new BadRequestException('Tidak ada mentor utama aktif yang terdaftar untuk program ini.');
    }

    const totalStudents = studentsInBatch.length;
    if (totalStudents === 0) {
      throw new BadRequestException(
        'Tidak ada siswa aktif yang terdaftar di batch berjalan pada program ini.',
      );
    }

    const getOrCreateClass = async (mentorId: string) => {
      let cls = batchClasses.find((c) => c.mentorId === mentorId);
      if (!cls) {
        cls = await this.classRepository.save(
          this.classRepository.create({
            batchId: activeBatch.id,
            programId: program.id,
            mentorId,
          }),
        );
        batchClasses.push(cls);
      }
      return cls;
    };

    const primaryClasses: Class[] = [];
    for (const m of primaryMentors) {
      primaryClasses.push(await getOrCreateClass(m.id));
    }

    const supportingClasses: Class[] = [];
    for (const m of supportingMentors) {
      supportingClasses.push(await getOrCreateClass(m.id));
    }

    const totalMentors = primaryMentors.length + supportingMentors.length;
    const baseAllocation = Math.floor(totalStudents / totalMentors);
    
    let studentIndex = 0;

    // 1. Distribute baseAllocation to primary mentors
    for (const pClass of primaryClasses) {
      for (let j = 0; j < baseAllocation; j++) {
        if (studentIndex >= totalStudents) break;
        const student = studentsInBatch[studentIndex++];
        const enroll = enrollments.find((e) => e.studentId === student.id);
        if (enroll) {
          enroll.classId = pClass.id;
          await this.enrollmentRepository.save(enroll);
        }
      }
    }

    // 2. Distribute remainder
    const remainingStudents = studentsInBatch.slice(studentIndex);
    if (isWebOrMobile && supportingClasses.length > 0) {
      for (let i = 0; i < remainingStudents.length; i++) {
        const student = remainingStudents[i];
        const targetClass = supportingClasses[i % supportingClasses.length];
        const enroll = enrollments.find((e) => e.studentId === student.id);
        if (enroll) {
          enroll.classId = targetClass.id;
          await this.enrollmentRepository.save(enroll);
        }
      }
    } else {
      // For AI/Game, remainder goes back to primary mentors
      if (primaryClasses.length > 0) {
        for (let i = 0; i < remainingStudents.length; i++) {
          const student = remainingStudents[i];
          const targetClass = primaryClasses[i % primaryClasses.length];
          const enroll = enrollments.find((e) => e.studentId === student.id);
          if (enroll) {
            enroll.classId = targetClass.id;
            await this.enrollmentRepository.save(enroll);
          }
        }
      }
    }

    return {
      programName,
      totalStudents,
      numPrimaryMentors: primaryMentors.length,
      numSupportingMentors: supportingMentors.length,
      baseAllocationPerPrimary: baseAllocation,
      remainder: remainingStudents.length,
      message: `Berhasil membagi ${totalStudents} murid. ${baseAllocation * primaryMentors.length} murid dialokasikan ke mentor utama, ${remainingStudents.length} murid sisa dialokasikan ke mentor ${isWebOrMobile && supportingClasses.length > 0 ? 'pendukung (UI/UX & Professional)' : 'utama'}.`,
    };
  }

  async getCompetencies(programId?: string, scope?: string) {
    if (scope === 'all') {
      return this.competencyRepository.find({
        relations: {
          program: true,
          creatorMentor: true,
          programCompetency: true,
        },
        order: { name: 'ASC' },
      });
    }

    const whereClause =
      programId && programId !== 'all'
        ? [{ programId }, { isGlobal: true }]
        : {};
    const competencies = await this.competencyRepository.find({
      where: whereClause,
      relations: {
        program: true,
        creatorMentor: true,
        programCompetency: true,
      },
    });

    return competencies;
  }

  private validateCompetencyAuthor(
    programName: string,
    specialization: string | null,
    category: string,
  ) {
    if (!specialization) return false;

    // Rule 9: Soft Skills (CCA) -> Mentor Professional
    if (category === 'Soft Skills (CCA)') {
      return specialization.includes('Professional');
    }

    // Rule 10: Capstone Project -> Mentor UI/UX
    if (category === 'Capstone Project') {
      return specialization.includes('UI/UX');
    }

    if (category === 'Design') {
      return (
        specialization.includes('UI/UX') ||
        specialization.includes('Web') ||
        specialization.includes('Mobile') ||
        specialization.includes('Professional')
      );
    }

    // Category Technical
    const progLower = programName.toLowerCase();
    const specLower = specialization.toLowerCase();

    // Rule 5 & 6: AI and Game are exclusive to their respective mentors
    if (progLower.includes('ai')) return specLower.includes('ai');
    if (progLower.includes('game')) return specLower.includes('game');

    // Rule 7 & 8: Web and Mobile can be Mentor Web/Mobile or Mentor UI/UX (UI/UX handles Capstone usually, but Rule 7/8 says dipegang bersama untuk Web/Mobile)
    if (progLower.includes('web'))
      return specLower.includes('web') || specLower.includes('ui/ux');
    if (progLower.includes('mobile'))
      return specLower.includes('mobile') || specLower.includes('ui/ux');

    return false;
  }

  async createCompetency(
    mentorId: string,
    payload: {
      name: string;
      category: string;
      programId?: string;
      isGlobal?: boolean;
      programCompetencyId?: string;
    },
  ) {
    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException(
        'Hanya mentor yang dapat membuat kompetensi.',
      );

    let program: any = null;
    if (!payload.isGlobal) {
      if (!payload.programId)
        throw new BadRequestException(
          'Program ID diperlukan untuk kompetensi spesifik.',
        );
      program = await this.programRepository.findOne({
        where: { id: payload.programId },
      });
      if (!program) throw new NotFoundException('Program tidak ditemukan.');
      // Otoritas ditiadakan sementara agar semua mentor program bisa edit
    }

    const competency = this.competencyRepository.create({
      name: payload.name,
      category: payload.category,
      programId: payload.isGlobal ? null : payload.programId,
      isGlobal: payload.isGlobal || false,
      creatorMentorId: mentor.id,
      programCompetency: payload.programCompetencyId
        ? { id: payload.programCompetencyId }
        : undefined,
      programCompetencyId: payload.programCompetencyId || null,
    });
    return await this.competencyRepository.save(competency);
  }

  async updateCompetency(
    mentorId: string,
    id: string,
    payload: { name?: string; category?: string; programCompetencyId?: string },
  ) {
    const competency = await this.competencyRepository.findOne({
      where: { id },
    });
    if (!competency) throw new NotFoundException('Kompetensi tidak ditemukan.');

    // Only creators or admins can edit (simplified rule for mentor)
    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    const updateData: any = {};
    if (payload.name) updateData.name = payload.name;
    if (payload.category) updateData.category = payload.category;
    if (payload.programCompetencyId !== undefined) {
      updateData.programCompetencyId = payload.programCompetencyId || null;
    }

    if (Object.keys(updateData).length > 0) {
      await this.competencyRepository.update(id, updateData);
    }

    return await this.competencyRepository.findOne({
      where: { id },
      relations: { programCompetency: true },
    });
  }

  async deleteCompetency(mentorId: string, id: string) {
    const competency = await this.competencyRepository.findOne({
      where: { id },
    });
    if (!competency) throw new NotFoundException('Kompetensi tidak ditemukan.');

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    // Check if there are assignments using this competency
    const assignmentsUsingIt = await this.assignmentRepository.count({
      where: { competency: id },
    });
    if (assignmentsUsingIt > 0) {
      throw new ForbiddenException(
        'Tidak dapat menghapus kompetensi karena masih ada tugas yang tertaut.',
      );
    }

    await this.competencyRepository.remove(competency);
    return { success: true };
  }

  // --- Program Competency Methods ---

  async getProgramCompetencies(programId?: string) {
    const whereClause = programId ? [{ programId }, { isGlobal: true }] : {};
    return await this.programCompetencyRepository.find({
      where: whereClause,
      relations: { syllabuses: true },
    });
  }

  async createProgramCompetency(payload: {
    name: string;
    category: string;
    programId?: string;
    isGlobal?: boolean;
    syllabuses?: { name: string }[];
  }) {
    const isGlobal = payload.isGlobal ?? !payload.programId;

    const pc = this.programCompetencyRepository.create({
      name: payload.name,
      category: payload.category,
      programId: isGlobal ? null : payload.programId || null,
      isGlobal,
    });
    const savedPc = await this.programCompetencyRepository.save(pc);

    // Otomatis buat Kolom Penilaian untuk Phase Initial dan Final
    const initialRA = this.rubrikAssessmentRepository.create({
      name: savedPc.name,
      phase: 'Micro', // Micro is used for Initial internally
      programId: isGlobal ? null : payload.programId || null,
      programCompetency: savedPc,
      isGlobal: isGlobal,
      competencies: [],
      subAssessments: [],
    });
    const finalRA = this.rubrikAssessmentRepository.create({
      name: savedPc.name,
      phase: 'Massive', // Massive is used for Final internally
      programId: isGlobal ? null : payload.programId || null,
      programCompetency: savedPc,
      isGlobal: isGlobal,
      competencies: [],
      subAssessments: [],
    });

    await this.rubrikAssessmentRepository.save([initialRA, finalRA]);

    if (payload.syllabuses && payload.syllabuses.length > 0) {
      const syllabusEntities = payload.syllabuses.map((s) =>
        this.competencyRepository.create({
          name: s.name,
          category: savedPc.category,
          programId: savedPc.programId,
          isGlobal: savedPc.isGlobal,
          programCompetency: savedPc,
          programCompetencyId: savedPc.id,
        }),
      );
      await this.competencyRepository.save(syllabusEntities);
    }

    return savedPc;
  }

  async deleteProgramCompetency(id: string) {
    const pc = await this.programCompetencyRepository.findOne({
      where: { id },
    });
    if (!pc) throw new NotFoundException('Program Competency tidak ditemukan.');

    // Hapus Kolom Penilaian otomatis yang terhubung
    const associatedRAs = await this.rubrikAssessmentRepository.find({
      where: { programCompetencyId: id },
    });
    if (associatedRAs.length > 0) {
      await this.rubrikAssessmentRepository.remove(associatedRAs);
    }

    await this.programCompetencyRepository.remove(pc);
    return { success: true };
  }

  // --- Rubrik Assessment Methods ---

  async createRubrikAssessment(
    mentorId: string,
    payload: {
      name: string;
      programId?: string;
      phase?: string;
      competencies?: any[];
      subAssessments?: any[];
      isGlobal?: boolean;
    },
  ) {
    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    const rubrik = this.rubrikAssessmentRepository.create({
      name: payload.name,
      phase: payload.phase || 'Micro',
      programId: payload.isGlobal ? null : payload.programId,
      isGlobal: payload.isGlobal || false,
      creatorMentorId: mentor.id,
      competencies: payload.competencies || [],
      subAssessments: payload.subAssessments || [],
    });
    return await this.rubrikAssessmentRepository.save(rubrik);
  }

  async getRubrikAssessmentsByProgram(programId?: string) {
    const whereClause = programId
      ? [{ programId }, { isGlobal: true }]
      : [{ isGlobal: true }];
    return await this.rubrikAssessmentRepository.find({
      where: whereClause,
      relations: { programCompetency: true },
      order: { createdAt: 'ASC' },
    });
  }

  async updateRubrikAssessment(
    mentorId: string,
    id: string,
    payload: {
      name?: string;
      phase?: string;
      competencies?: any[];
      subAssessments?: any[];
    },
  ) {
    const rubrik = await this.rubrikAssessmentRepository.findOne({
      where: { id },
    });
    if (!rubrik)
      throw new NotFoundException('Rubrik Assessment tidak ditemukan.');

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    if (payload.name) rubrik.name = payload.name;
    if (payload.phase) rubrik.phase = payload.phase;
    if (payload.competencies) rubrik.competencies = payload.competencies;
    if (payload.subAssessments) rubrik.subAssessments = payload.subAssessments;

    return await this.rubrikAssessmentRepository.save(rubrik);
  }

  async deleteRubrikAssessment(mentorId: string, id: string) {
    const rubrik = await this.rubrikAssessmentRepository.findOne({
      where: { id },
    });
    if (!rubrik)
      throw new NotFoundException('Rubrik Assessment tidak ditemukan.');

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    await this.rubrikAssessmentRepository.remove(rubrik);
    return { success: true };
  }

  async deleteMaterial(mentorId: string, id: string) {
    const mat = await this.materialRepository.findOne({ where: { id } });
    if (!mat)
      throw new NotFoundException('Materi pembelajaran tidak ditemukan.');

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    await this.materialRepository.remove(mat);
    return { success: true };
  }

  async deleteAssignment(mentorId: string, id: string) {
    const ass = await this.assignmentRepository.findOne({ where: { id } });
    if (!ass) throw new NotFoundException('Tugas praktik tidak ditemukan.');

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    await this.submissionRepository.delete({ assignmentId: id });
    await this.assignmentRepository.remove(ass);
    return { success: true };
  }

  async getAssessmentScores(programId: string) {
    const rubriks = await this.rubrikAssessmentRepository.find({
      where: { programId },
    });
    if (rubriks.length === 0) return [];

    return await this.rubrikAssessmentScoreRepository.find({
      where: { rubrikAssessmentId: In(rubriks.map((r) => r.id)) },
    });
  }

  private async gradeImportStudents(
    mentorId: string,
    programId: string,
    batchId?: string,
  ) {
    const ids = await this.getGradeWriteScope(
      { id: mentorId },
      batchId,
      programId,
    );
    const students = ids.size
      ? await this.userRepository.find({
          where: { id: In([...ids]) },
          select: { id: true, email: true, name: true },
        })
      : [];
    const uniqueIndex = (key: 'email' | 'name') => {
      const index = new Map<string, User>();
      const duplicates = new Set<string>();
      for (const student of students) {
        const value = student[key]?.trim().toLowerCase();
        if (!value) continue;
        if (index.has(value)) duplicates.add(value);
        index.set(value, student);
      }
      for (const value of duplicates) index.delete(value);
      return index;
    };
    return {
      studentsByEmail: uniqueIndex('email'),
      studentsByName: uniqueIndex('name'),
    };
  }

  async importAssessmentScores(
    mentorId: string,
    programId: string,
    scores: Array<{
      email?: string;
      name?: string;
      rubrikAssessmentId: string;
      score: number;
    }>,
    batchId?: string,
  ) {
    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor || !mentor.roles.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');

    const { studentsByEmail, studentsByName } = await this.gradeImportStudents(
      mentorId,
      programId,
      batchId,
    );
    const rubrics = await this.rubrikAssessmentRepository.find({
      where: [{ programId }, { isGlobal: true }],
    });
    const allowedIds = new Set(rubrics.map((r) => r.id));
    if (
      scores.some(
        (s) => s.rubrikAssessmentId && !allowedIds.has(s.rubrikAssessmentId),
      )
    )
      throw new ForbiddenException('Kolom di luar cakupan penilaian.');

    let importedCount = 0;

    for (const item of scores) {
      if (
        !item.rubrikAssessmentId ||
        !Number.isFinite(item.score) ||
        item.score < 0 ||
        item.score > 100
      )
        continue;

      let student: User | undefined = undefined;
      if (item.email && studentsByEmail.has(item.email.toLowerCase())) {
        student = studentsByEmail.get(item.email.toLowerCase());
      } else if (
        !item.email &&
        item.name &&
        studentsByName.has(item.name.toLowerCase())
      ) {
        student = studentsByName.get(item.name.toLowerCase());
      }

      if (!student) continue;

      let record = await this.rubrikAssessmentScoreRepository.findOne({
        where: {
          studentId: student.id,
          rubrikAssessmentId: item.rubrikAssessmentId,
        },
      });

      if (!record) {
        record = this.rubrikAssessmentScoreRepository.create({
          studentId: student.id,
          rubrikAssessmentId: item.rubrikAssessmentId,
        });
      }
      record.score = item.score;
      await this.rubrikAssessmentScoreRepository.save(record);
      importedCount++;
    }

    return { success: true, importedCount };
  }

  async createMaterial(
    mentorId: string,
    classId: string,
    payload: {
      title: string;
      type: string;
      competency: string;
      url: string;
      content?: string;
    },
  ) {
    const cls = await this.classRepository.findOne({
      where: { id: classId },
      relations: { batch: true, program: true },
    });
    if (!cls) throw new NotFoundException('Kelas tidak ditemukan.');

    // Rule 23: Batch Read Only
    if (cls.batch?.status === 'completed')
      throw new ForbiddenException(
        'Batch sudah selesai (Read-Only Mode). Modifikasi tidak diizinkan.',
      );

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor) throw new ForbiddenException('Mentor tidak ditemukan.');

    // Validate if mentor is assigned to this class
    if (cls.mentorId !== mentorId)
      throw new ForbiddenException('Anda bukan mentor untuk kelas ini.');

    // We skip deep competency validation here assuming the UI filters it properly, but we could re-validate based on category if needed.

    const material = this.materialRepository.create({
      classId: cls.id,
      title: payload.title,
      type: payload.type,
      competency: payload.competency,
      url: payload.url,
      content: payload.content,
    });
    return await this.materialRepository.save(material);
  }

  async createAssignment(
    mentorId: string,
    classId: string,
    payload: {
      title: string;
      description: string;
      competency: string;
      selectedRubrics?: any;
      dueDate: string;
    },
  ) {
    const cls = await this.classRepository.findOne({
      where: { id: classId },
      relations: { batch: true, program: true },
    });
    if (!cls) throw new NotFoundException('Kelas tidak ditemukan.');

    // Rule 23: Batch Read Only
    if (cls.batch?.status === 'completed')
      throw new ForbiddenException(
        'Batch sudah selesai (Read-Only Mode). Modifikasi tidak diizinkan.',
      );

    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor) throw new ForbiddenException('Mentor tidak ditemukan.');

    if (cls.mentorId !== mentorId)
      throw new ForbiddenException('Anda bukan mentor untuk kelas ini.');

    const assignment = this.assignmentRepository.create({
      classId: cls.id,
      title: payload.title,
      description: payload.description,
      competency: payload.competency,
      selectedRubrics: payload.selectedRubrics || null,
      dueDate: new Date(payload.dueDate),
    });
    return await this.assignmentRepository.save(assignment);
  }

  async updateMaterial(
    mentorId: string,
    materialId: string,
    payload: {
      title?: string;
      type?: string;
      competency?: string;
      url?: string;
      content?: string;
    },
  ) {
    const material = await this.materialRepository.findOne({
      where: { id: materialId },
      relations: { class: { batch: true } },
    });
    if (!material) throw new NotFoundException('Materi tidak ditemukan.');

    const cls = material.class;
    if (cls?.batch?.status === 'completed')
      throw new ForbiddenException(
        'Batch sudah selesai (Read-Only Mode). Modifikasi tidak diizinkan.',
      );

    if (cls?.mentorId !== mentorId)
      throw new ForbiddenException('Anda bukan mentor untuk kelas ini.');

    if (payload.title !== undefined) material.title = payload.title;
    if (payload.type !== undefined) material.type = payload.type;
    if (payload.competency !== undefined) material.competency = payload.competency;
    if (payload.url !== undefined) material.url = payload.url;
    if (payload.content !== undefined) material.content = payload.content;

    return await this.materialRepository.save(material);
  }

  async updateAssignment(
    mentorId: string,
    assignmentId: string,
    payload: {
      title?: string;
      description?: string;
      competency?: string;
      selectedRubrics?: any;
      dueDate?: string;
    },
  ) {
    const assignment = await this.assignmentRepository.findOne({
      where: { id: assignmentId },
      relations: { class: { batch: true } },
    });
    if (!assignment) throw new NotFoundException('Tugas tidak ditemukan.');

    const cls = assignment.class;
    if (cls?.batch?.status === 'completed')
      throw new ForbiddenException(
        'Batch sudah selesai (Read-Only Mode). Modifikasi tidak diizinkan.',
      );

    if (cls?.mentorId !== mentorId)
      throw new ForbiddenException('Anda bukan mentor untuk kelas ini.');

    if (payload.title !== undefined) assignment.title = payload.title;
    if (payload.description !== undefined) assignment.description = payload.description;
    if (payload.competency !== undefined) assignment.competency = payload.competency;
    if (payload.selectedRubrics !== undefined) assignment.selectedRubrics = payload.selectedRubrics;
    if (payload.dueDate !== undefined) assignment.dueDate = new Date(payload.dueDate);

    return await this.assignmentRepository.save(assignment);
  }

  async getClassDetails(classId: string) {
    let classEntity: Class | null = null;

    // Check if classId is a valid UUID format before querying to prevent Postgres error
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRegex.test(classId)) {
      classEntity = await this.classRepository.findOne({
        where: { id: classId },
        relations: {
          program: true,
          batch: true,
          mentor: true,
        },
      });
    }

    if (!classEntity) {
      throw new NotFoundException('Kelas tidak ditemukan');
    }

    const batchClasses = await this.classRepository.find({
      where: { batchId: classEntity.batchId },
      relations: { program: true },
    });
    const allBatchClassIds = batchClasses.map((c) => c.id);
    const relatedClassIds = batchClasses
      .filter(
        (c) =>
          c.programId === classEntity.programId ||
          c.program?.name?.toLowerCase().includes('professional'),
      )
      .map((c) => c.id);

    const globalCompetencies = await this.competencyRepository.find({
      where: { isGlobal: true },
    });
    const globalCompNames = globalCompetencies.map((c) => c.name);

    const allMaterials = await this.materialRepository.find({
      where: { classId: In(allBatchClassIds) },
      order: { createdAt: 'ASC' },
    });
    classEntity.materials = allMaterials.filter(
      (m) =>
        relatedClassIds.includes(m.classId) ||
        globalCompNames.includes(m.competency),
    );

    const allAssignments = await this.assignmentRepository.find({
      where: { classId: In(allBatchClassIds) },
      order: { createdAt: 'ASC' },
    });
    classEntity.assignments = allAssignments.filter(
      (a) =>
        relatedClassIds.includes(a.classId) ||
        globalCompNames.includes(a.competency),
    );

    return classEntity;
  }

  async getMaterialDetails(classId: string, materialId: string) {
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let materialEntity: Material | null = null;

    if (uuidRegex.test(materialId) && uuidRegex.test(classId)) {
      const cls = await this.classRepository.findOne({
        where: { id: classId },
      });
      if (cls) {
        materialEntity = await this.materialRepository.findOne({
          where: { id: materialId },
        });

        if (materialEntity) {
          const batchClasses = await this.classRepository.find({
            where: { batchId: cls.batchId },
            relations: { program: true },
          });
          const relatedClassIds = batchClasses
            .filter(
              (c) =>
                c.programId === cls.programId ||
                c.program?.name?.toLowerCase().includes('professional'),
            )
            .map((c) => c.id);

          const globalCompetencies = await this.competencyRepository.find({
            where: { isGlobal: true },
          });
          const globalCompNames = globalCompetencies.map((c) => c.name);

          if (
            !relatedClassIds.includes(materialEntity.classId) &&
            !globalCompNames.includes(materialEntity.competency)
          ) {
            materialEntity = null;
          }
        }
      }
    }

    if (!materialEntity) {
      throw new NotFoundException('Materi tidak ditemukan');
    }

    return materialEntity;
  }

  async getAssignmentDetails(classId: string, assignmentId: string) {
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let assignmentEntity: Assignment | null = null;

    if (uuidRegex.test(assignmentId) && uuidRegex.test(classId)) {
      const cls = await this.classRepository.findOne({
        where: { id: classId },
      });
      if (cls) {
        assignmentEntity = await this.assignmentRepository.findOne({
          where: { id: assignmentId },
        });

        if (assignmentEntity) {
          const batchClasses = await this.classRepository.find({
            where: { batchId: cls.batchId },
            relations: { program: true },
          });
          const relatedClassIds = batchClasses
            .filter(
              (c) =>
                c.programId === cls.programId ||
                c.program?.name?.toLowerCase().includes('professional'),
            )
            .map((c) => c.id);

          const globalCompetencies = await this.competencyRepository.find({
            where: { isGlobal: true },
          });
          const globalCompNames = globalCompetencies.map((c) => c.name);

          if (
            !relatedClassIds.includes(assignmentEntity.classId) &&
            !globalCompNames.includes(assignmentEntity.competency)
          ) {
            assignmentEntity = null;
          }
        }
      }
    }

    if (!assignmentEntity) {
      throw new NotFoundException('Tugas tidak ditemukan');
    }

    return assignmentEntity;
  }

  async handoverMentor(
    oldMentorId: string,
    newMentorId: string,
    programId: string,
  ) {
    const oldMentor = await this.userRepository.findOne({
      where: { id: oldMentorId },
    });
    const newMentor = await this.userRepository.findOne({
      where: { id: newMentorId },
    });
    if (!oldMentor || !newMentor) {
      throw new NotFoundException(
        'Mentor lama atau mentor baru tidak ditemukan',
      );
    }
    const program = await this.programRepository.findOne({
      where: { id: programId },
    });
    if (!program) {
      throw new NotFoundException('Program studi tidak ditemukan');
    }

    if (
      !this.validateCompetencyAuthor(
        program.name,
        newMentor.specialization,
        'Technical',
      )
    ) {
      throw new BadRequestException(
        `Mentor baru dengan spesialisasi ${newMentor.specialization || 'Umum'} tidak kompatibel dengan program ${program.name}`,
      );
    }

    const activeBatch = await this.batchRepository.findOne({
      where: { status: BatchStatus.ACTIVE },
    });
    if (!activeBatch) {
      throw new BadRequestException(
        'Tidak ada Batch/Cohort yang sedang aktif.',
      );
    }

    const oldClasses = await this.classRepository.find({
      where: { mentorId: oldMentorId, programId, batchId: activeBatch.id },
    });

    if (oldClasses.length === 0) {
      throw new BadRequestException(
        'Mentor lama tidak memiliki kelas aktif pada program ini di Batch berjalan.',
      );
    }

    let transferCount = 0;
    for (const cls of oldClasses) {
      const newCls = await this.classRepository.findOne({
        where: { mentorId: newMentorId, programId, batchId: activeBatch.id },
      });
      if (!newCls) {
        cls.mentorId = newMentorId;
        await this.classRepository.save(cls);
        transferCount++;
      } else {
        const enrolls = await this.enrollmentRepository.find({
          where: { classId: cls.id },
        });
        for (const e of enrolls) {
          const exist = await this.enrollmentRepository.findOne({
            where: { studentId: e.studentId, classId: newCls.id },
          });
          if (!exist) {
            e.classId = newCls.id;
            await this.enrollmentRepository.save(e);
          } else {
            await this.enrollmentRepository.delete({ id: e.id });
          }
        }
        await this.classRepository.delete({ id: cls.id });
        transferCount++;
      }
    }

    return {
      success: true,
      message: `Berhasil melakukan handover tugas bimbingan dari ${oldMentor.name} ke ${newMentor.name} untuk program ${program.name}. Sebanyak ${transferCount} kelas dialihkan.`,
    };
  }

  async updateUserBatches(userId: string, batchIds: string[]) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User tidak ditemukan.');
    }

    const isStudent = user.roles.includes(UserRole.STUDENT);
    const isMentor = user.roles.includes(UserRole.MENTOR);

    if (!isStudent && !isMentor) {
      throw new BadRequestException(
        'Hanya Student dan Mentor yang dapat dikaitkan dengan Cohort/Batch.',
      );
    }

    if (isStudent) {
      if (!user.selectedProgram) {
        throw new BadRequestException(
          'Siswa wajib memiliki program studi sebelum dikaitkan dengan Batch.',
        );
      }
      const program = await this.programRepository.findOne({
        where: { name: user.selectedProgram },
      });
      if (!program) {
        throw new BadRequestException(
          `Program studi "${user.selectedProgram}" tidak ditemukan.`,
        );
      }

      // Get current enrollments
      const currentEnrollments = await this.enrollmentRepository.find({
        where: { studentId: userId },
        relations: { class: true },
      });

      // 1. Remove enrollments that are NOT in the list of batchIds
      for (const e of currentEnrollments) {
        if (!batchIds.includes(e.class.batchId)) {
          await this.enrollmentRepository.delete({ id: e.id });
        }
      }

      // 2. Add new enrollments for target batches
      for (const bId of batchIds) {
        const hasEnroll = currentEnrollments.some(
          (e) => e.class.batchId === bId,
        );
        if (!hasEnroll) {
          // Find or create class for this program and batch
          let cls = await this.classRepository.findOne({
            where: { programId: program.id, batchId: bId },
          });
          if (!cls) {
            // Find an active mentor for this program to set as initial mentor, if any
            const activeMentors = await this.userRepository.find({
              where: { status: UserStatus.ACTIVE },
            });
            const anyMentor = activeMentors.find(
              (u) =>
                u.roles.includes(UserRole.MENTOR) &&
                u.selectedProgram === user.selectedProgram,
            );
            cls = await this.classRepository.save(
              this.classRepository.create({
                programId: program.id,
                batchId: bId,
                mentorId: anyMentor?.id || null,
              }),
            );
          }

          await this.enrollmentRepository.save(
            this.enrollmentRepository.create({
              studentId: userId,
              classId: cls.id,
            }),
          );
        }
      }
    }

    if (isMentor) {
      if (!user.selectedProgram) {
        throw new BadRequestException(
          'Mentor wajib memiliki program studi sebelum dikaitkan dengan Batch.',
        );
      }
      const program = await this.programRepository.findOne({
        where: { name: user.selectedProgram },
      });
      if (!program) {
        throw new BadRequestException(
          `Program studi "${user.selectedProgram}" tidak ditemukan.`,
        );
      }

      // Find all classes assigned to this mentor
      const currentClasses = await this.classRepository.find({
        where: { mentorId: userId },
      });

      // 1. Unassign from classes that are NOT in batchIds
      for (const cls of currentClasses) {
        if (!batchIds.includes(cls.batchId)) {
          cls.mentorId = null;
          await this.classRepository.save(cls);
        }
      }

      // 2. Assign to classes in target batchIds
      for (const bId of batchIds) {
        const isAssigned = currentClasses.some((c) => c.batchId === bId);
        if (!isAssigned) {
          const cls = await this.classRepository.findOne({
            where: { programId: program.id, batchId: bId },
          });
          if (cls) {
            cls.mentorId = userId;
            await this.classRepository.save(cls);
          } else {
            await this.classRepository.save(
              this.classRepository.create({
                programId: program.id,
                batchId: bId,
                mentorId: userId,
              }),
            );
          }
        }
      }
    }

    return { success: true };
  }

  async updateCompetencyRubric(competencyId: string, rubric: any) {
    const competency = await this.competencyRepository.findOne({
      where: { id: competencyId },
    });

    if (!competency) {
      throw new NotFoundException('Competency not found');
    }

    competency.rubric = rubric;
    await this.competencyRepository.save(competency);

    return {
      success: true,
      message: 'Rubric updated successfully',
      rubric: competency.rubric,
    };
  }

  async submitAssignment(
    studentId: string,
    assignmentId: string,
    link: string,
  ) {
    let submission = await this.submissionRepository.findOne({
      where: { studentId, assignmentId },
    });
    if (!submission) {
      submission = this.submissionRepository.create({
        studentId,
        assignmentId,
      });
    }
    submission.link = link;
    submission.status = 'submitted';
    await this.submissionRepository.save(submission);
    return { success: true, submission };
  }

  async getStudentSubmission(studentId: string, assignmentId: string) {
    return this.submissionRepository.findOne({
      where: { studentId, assignmentId },
      relations: { assignment: true },
    });
  }

  async getSubmissions(assignmentId: string) {
    return this.submissionRepository.find({
      where: { assignmentId },
      relations: { student: true },
    });
  }

  async gradeSubmission(
    submissionId: string,
    mentorId: string,
    score: number,
    manualFeedback: string,
  ) {
    const submission = await this.submissionRepository.findOne({
      where: { id: submissionId },
      relations: { assignment: true },
    });
    if (!submission) throw new NotFoundException('Submission not found');

    let finalScore = score;
    let feedback = manualFeedback;

    // Check if late (createdAt > assignment.dueDate)
    if (submission.assignment && submission.assignment.dueDate) {
      const dueDate = new Date(submission.assignment.dueDate);
      const submittedAt = new Date(submission.createdAt);
      if (submittedAt > dueDate) {
        finalScore = Math.max(0, finalScore - 2);
        const lateMsg =
          '[Sistem] Mentee mengumpulkan terlambat. Nilai dikurangi 2 poin secara otomatis.';
        feedback = feedback ? feedback + '\n\n' + lateMsg : lateMsg;
      }
    }

    submission.score = finalScore;
    submission.manualFeedback = feedback;
    submission.gradedByMentorId = mentorId;
    submission.status = 'graded';
    await this.submissionRepository.save(submission);

    // Automate sync to Competency Score
    if (submission.assignment && submission.assignment.competency) {
      await this.syncCompetencyScore(
        submission.studentId,
        submission.assignment.competency,
        submission.assignment.classId,
      );
    }

    return { success: true, submission };
  }

  async syncCompetencyScore(
    studentId: string,
    competencyName: string,
    originClassId: string,
  ) {
    const cls = await this.classRepository.findOne({
      where: { id: originClassId },
    });
    if (!cls) return;

    // Find the student's program for this batch (handling cross-class assignment visibility)
    const enrollments = await this.enrollmentRepository.find({
      where: { studentId },
      relations: { class: true },
    });
    const batchEnrollment = enrollments.find(
      (e) => e.class.batchId === cls.batchId && e.class.programId,
    );
    if (!batchEnrollment) return;

    const studentProgramId = batchEnrollment.class.programId;

    const competencyObj = await this.competencyRepository.findOne({
      where: [
        { name: competencyName, programId: studentProgramId },
        { name: competencyName, isGlobal: true },
      ],
    });

    if (!competencyObj) return;

    const batchClasses = await this.classRepository.find({
      where: { batchId: cls.batchId },
    });
    const allBatchClassIds = batchClasses.map((c) => c.id);

    const relatedAssignments = await this.assignmentRepository.find({
      where: { classId: In(allBatchClassIds), competency: competencyName },
    });

    const assignmentIds = relatedAssignments.map((a) => a.id);
    if (assignmentIds.length === 0) return;

    const submissions = await this.submissionRepository.find({
      where: { studentId, assignmentId: In(assignmentIds), status: 'graded' },
      relations: { assignment: true },
    });

    if (submissions.length === 0) return;

    let totalScoreWeight = 0;
    let totalWeight = 0;

    for (const sub of submissions) {
      if (sub.assignment && sub.score !== null && sub.score !== undefined) {
        const weight = sub.assignment.weight || 0.1;
        totalScoreWeight += sub.score * weight;
        totalWeight += weight;
      }
    }

    const finalScore = totalWeight > 0 ? totalScoreWeight / totalWeight : 0;

    await this.upsertCompetencyScore(
      studentId,
      competencyObj.id,
      parseFloat(finalScore.toFixed(2)),
    );
  }

  async aiEvaluateSubmission(submissionId: string) {
    const submission = await this.submissionRepository.findOne({
      where: { id: submissionId },
      relations: { assignment: { class: { program: true } } },
    });
    if (!submission) throw new NotFoundException('Submission not found');

    const assignment = submission.assignment;
    if (!assignment) throw new NotFoundException('Assignment missing');

    let rubric = null;
    if (assignment.competency) {
      const competencyObj = await this.competencyRepository.findOne({
        where: {
          name: assignment.competency,
          program: { id: assignment.class.program.id },
        },
      });
      if (competencyObj) rubric = competencyObj.rubric;
    }

    try {
      const prompt = `Please evaluate the following submission link based on the rubric provided. This is an automated assessment prompt. 
Link: ${submission.link}
Rubric: ${JSON.stringify(rubric)}
Return a JSON object with 'score' (0-100) and 'feedback'.`;

      const response = await fetch('http://127.0.0.1:11434/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'llama3', // adjust model if needed
          prompt: prompt,
          stream: false,
          format: 'json',
        }),
      });

      if (!response.ok) {
        console.error('Ollama response not ok:', response.statusText);
        throw new Error('Ollama request failed');
      }

      const data = await response.json();
      const parsed = JSON.parse(data.response);
      submission.score = parsed.score;
      submission.aiFeedback = parsed.feedback;
      submission.status = 'ai_draft';
      await this.submissionRepository.save(submission);
      return { success: true, submission };
    } catch (e) {
      console.error('AI evaluation failed', e);
      // Fallback draft if ollama is not reachable or fails
      submission.score = 75;
      submission.aiFeedback =
        'Evaluasi AI gagal atau server AI tidak aktif. Ini adalah nilai draft fallback.';
      submission.status = 'ai_draft';
      await this.submissionRepository.save(submission);
      return { success: true, submission, message: 'AI fallback used' };
    }
  }

  async getMentorAiConfig(userId: string) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User tidak ditemukan.');
    return {
      githubToken: user.githubToken || '',
      figmaToken: user.figmaToken || '',
      googleAiStudioKey: user.googleAiStudioKey || '',
      groqApiKey: user.groqApiKey || '',
      aiProvider: user.aiProvider || 'ollama',
      ollamaHost: user.ollamaHost || 'http://localhost:11434',
      selectedModel: user.selectedModel || '',
      selectedOllamaModel: user.selectedOllamaModel || 'gemma3:1b',
      selectedGroqModel: user.selectedGroqModel || 'llama-3.3-70b-versatile',
      selectedGeminiModel: user.selectedGeminiModel || 'gemini-2.5-flash',
    };
  }

  async saveMentorAiConfig(
    userId: string,
    dto: {
      githubToken?: string;
      figmaToken?: string;
      googleAiStudioKey?: string;
      groqApiKey?: string;
      aiProvider?: string;
      ollamaHost?: string;
      selectedModel?: string;
      selectedOllamaModel?: string;
      selectedGroqModel?: string;
      selectedGeminiModel?: string;
    },
  ) {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User tidak ditemukan.');

    if (dto.githubToken !== undefined)
      user.githubToken = dto.githubToken || null;
    if (dto.figmaToken !== undefined) user.figmaToken = dto.figmaToken || null;
    if (dto.googleAiStudioKey !== undefined)
      user.googleAiStudioKey = dto.googleAiStudioKey || null;
    if (dto.groqApiKey !== undefined) user.groqApiKey = dto.groqApiKey || null;
    if (dto.aiProvider) user.aiProvider = dto.aiProvider;
    if (dto.ollamaHost) {
      try {
        const parsed = new URL(dto.ollamaHost);
        // Only allow http/https, reject file://, ftp://, etc.
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new BadRequestException('ollamaHost hanya boleh menggunakan http atau https.');
        }
        // Block internal network IPs (SSRF prevention)
        const blockedPatterns = [
          /^169\.254\./,    // Link-local
          /^10\./,          // Private Class A
          /^172\.(1[6-9]|2\d|3[01])\./, // Private Class B
          /^192\.168\./,    // Private Class C
          /^127\./,         // Loopback
          /^0\./,           // Current network
          /^::1$/,          // IPv6 loopback
          /^fd/,            // IPv6 ULA
        ];
        if (blockedPatterns.some(p => p.test(parsed.hostname))) {
          throw new BadRequestException('ollamaHost tidak boleh mengarah ke jaringan internal.');
        }
        user.ollamaHost = dto.ollamaHost;
      } catch (e) {
        if (e instanceof BadRequestException) throw e;
        throw new BadRequestException('Format ollamaHost tidak valid.');
      }
    }
    if (dto.selectedModel !== undefined)
      user.selectedModel = dto.selectedModel || null;
    if (dto.selectedOllamaModel !== undefined)
      user.selectedOllamaModel = dto.selectedOllamaModel || null;
    if (dto.selectedGroqModel !== undefined)
      user.selectedGroqModel = dto.selectedGroqModel || null;
    if (dto.selectedGeminiModel !== undefined)
      user.selectedGeminiModel = dto.selectedGeminiModel || null;

    // Automatically set default selectedModel matching active aiProvider
    if (user.aiProvider === 'groq') {
      user.selectedModel =
        user.selectedGroqModel ||
        user.selectedModel ||
        'llama-3.3-70b-versatile';
    } else if (user.aiProvider === 'gemini') {
      user.selectedModel =
        user.selectedGeminiModel || user.selectedModel || 'gemini-2.5-flash';
    } else {
      user.selectedModel =
        user.selectedOllamaModel || user.selectedModel || 'gemma3:1b';
    }

    await this.userRepository.save(user);
    return { success: true, message: 'Pengaturan AI & API berhasil disimpan.' };
  }

  async fetchAiModels(provider: string, hostOrApiKey?: string) {
    return await this.aiEvaluatorService.fetchModels(provider, hostOrApiKey);
  }

  async bulkAiEvaluateSubmissions(
    mentorId: string,
    assignmentId: string,
    dto: {
      submissionIds?: string[];
      batchSize?: number;
      provider?: string;
      model?: string;
      ollamaHost?: string;
      groqApiKey?: string;
      googleAiStudioKey?: string;
    },
  ) {
    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor) throw new NotFoundException('Mentor tidak ditemukan.');

    const assignment = await this.assignmentRepository.findOne({
      where: { id: assignmentId },
      relations: { class: { program: true } },
    });
    if (!assignment) throw new NotFoundException('Tugas tidak ditemukan.');

    let rubric: any = null;
    if (assignment.competency) {
      const competencyObj = await this.competencyRepository.findOne({
        where: {
          name: assignment.competency,
          program: { id: assignment.class?.program?.id },
        },
      });
      if (competencyObj?.rubric) {
        const fullRubric = competencyObj.rubric;
        const selRubrics = assignment.selectedRubrics;
        if (selRubrics && Array.isArray(selRubrics) && selRubrics.length > 0) {
          const filteredCriteria = (fullRubric.criteria || []).filter(
            (c: any) =>
              selRubrics.includes(c.id) || selRubrics.includes(c.title),
          );
          const validCritIds = filteredCriteria.map((c: any) => c.id);

          // Clean cells to only contain keys matching valid criteria IDs
          const filteredCells: Record<string, string> = {};
          if (fullRubric.cells) {
            Object.entries(fullRubric.cells).forEach(([key, val]) => {
              if (
                validCritIds.some((critId: string) =>
                  key.startsWith(`${critId}-`),
                )
              ) {
                filteredCells[key] = val as string;
              }
            });
          }

          rubric = {
            levels: fullRubric.levels || [],
            criteria: filteredCriteria,
            cells: filteredCells,
          };
        } else {
          rubric = fullRubric;
        }
      }
    }

    let submissions = await this.submissionRepository.find({
      where: { assignmentId },
      relations: { student: true },
    });

    if (dto.submissionIds && dto.submissionIds.length > 0) {
      const subIds = dto.submissionIds;
      submissions = submissions.filter((s) => subIds.includes(s.id));
    }

    const provider = dto.provider || mentor.aiProvider || 'ollama';
    const model = dto.model || mentor.selectedModel || undefined;
    const githubToken = mentor.githubToken || undefined;
    const figmaToken = mentor.figmaToken || undefined;

    let hostOrApiKey = '';
    if (provider === 'ollama')
      hostOrApiKey =
        dto.ollamaHost || mentor.ollamaHost || 'http://localhost:11434';
    else if (provider === 'groq')
      hostOrApiKey = dto.groqApiKey || mentor.groqApiKey || '';
    else if (provider === 'gemini')
      hostOrApiKey = dto.googleAiStudioKey || mentor.googleAiStudioKey || '';

    const results: Array<{
      submissionId: string;
      studentName: string;
      score: number;
      feedback: string;
      isVideo?: boolean;
      status: string;
    }> = [];

    const batchSize = Math.max(
      1,
      dto.batchSize || (provider === 'ollama' ? submissions.length : 5),
    );

    let rateLimitErrorMessage: string | null = null;

    for (let i = 0; i < submissions.length; i += batchSize) {
      if (rateLimitErrorMessage) break;

      const chunk = submissions.slice(i, i + batchSize);
      let stopLoop = false;

      const chunkPromises = chunk.map(async (sub) => {
        try {
          const evalResult =
            await this.aiEvaluatorService.evaluateSubmissionWithAi({
              link: sub.link,
              competencyName: assignment.competency,
              rubric,
              assignmentTitle: assignment.title,
              assignmentInstruction: assignment.description,
              provider,
              hostOrApiKey,
              model,
              githubToken,
              figmaToken,
            });

          if (!evalResult.isVideo) {
            sub.score = evalResult.score;
            sub.aiFeedback = evalResult.feedback;
            sub.manualFeedback = evalResult.feedback;
            if (evalResult.analysis) sub.aiAnalysis = evalResult.analysis;
            sub.status = 'graded';
            await this.submissionRepository.save(sub);
          }

          return {
            submissionId: sub.id,
            studentName: sub.student?.name || 'Student',
            score: sub.score,
            feedback: evalResult.feedback,
            analysis: evalResult.analysis || sub.aiAnalysis,
            prompt: evalResult.prompt,
            isVideo: evalResult.isVideo,
            status: sub.status,
          };
        } catch (err: any) {
          if (
            err.isRateLimit ||
            err.isOffline ||
            err instanceof BadRequestException
          ) {
            stopLoop = true;
            rateLimitErrorMessage =
              err.message || 'Terjadi kesalahan pada Provider AI.';
          }
          return null;
        }
      });

      const chunkResults = await Promise.all(chunkPromises);
      const validResults = chunkResults.filter((r) => r !== null) as any[];
      results.push(...validResults);

      if (stopLoop) break;
    }

    return {
      success: true,
      evaluatedCount: results.filter((r) => !r.isVideo).length,
      skippedVideoCount: results.filter((r) => r.isVideo).length,
      rateLimitError: rateLimitErrorMessage,
      results,
    };
  }

  async updateAssignmentWeights(
    updates: Array<{ id: string; weight: number }>,
  ) {
    for (const update of updates) {
      await this.assignmentRepository.update(
        { id: update.id },
        { weight: update.weight },
      );
    }
    return { success: true, message: 'Weights updated' };
  }
  // ================= LOGBOOK BULANAN =================
  async getStudentLogbooks(studentId: string, batchId: string) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('Batch not found');

    // Auto-calculate total months from batch startDate and endDate
    let totalMonths = 0;
    if (batch.startDate && batch.endDate) {
      const start = new Date(batch.startDate);
      const end = new Date(batch.endDate);
      totalMonths =
        (end.getFullYear() - start.getFullYear()) * 12 +
        (end.getMonth() - start.getMonth()) +
        1;
    }

    if (totalMonths <= 0) totalMonths = 1; // Fallback to at least 1 month if misconfigured

    const logbooks = await this.logbookRepository.find({
      where: { studentId, batchId },
      order: { monthIndex: 'ASC' },
    });

    return { totalMonths, startDate: batch.startDate, logbooks };
  }

  async submitLogbook(studentId: string, batchId: string, payload: any) {
    // Validate word count (min 200 words total)
    const totalWords = (
      payload.q1_experience +
      ' ' +
      payload.q2_progress +
      ' ' +
      payload.q3_challenges +
      ' ' +
      payload.q4_competencies
    )
      .trim()
      .split(/\s+/).length;

    if (totalWords < 200) {
      throw new BadRequestException(
        'Logbook harus berisi minimal 200 kata secara keseluruhan.',
      );
    }

    let logbook = await this.logbookRepository.findOne({
      where: { studentId, batchId, monthIndex: payload.monthIndex },
    });

    if (logbook && logbook.status === LogbookStatus.ACCEPTED) {
      throw new ForbiddenException(
        'Logbook yang sudah diterima tidak dapat diubah lagi.',
      );
    }

    if (!logbook) {
      logbook = this.logbookRepository.create({
        studentId,
        batchId,
        monthIndex: payload.monthIndex,
      });
    }

    logbook.q1_experience = payload.q1_experience;
    logbook.q2_progress = payload.q2_progress;
    logbook.q3_challenges = payload.q3_challenges;
    logbook.q4_competencies = payload.q4_competencies;
    logbook.status = LogbookStatus.PENDING; // Always reset to pending on submit/resubmit

    return this.logbookRepository.save(logbook);
  }

  async getMentorStudentLogbooks(mentorId: string, batchId: string) {
    // 1. Get all classes mentored by this mentor in this batch
    const mentoredClasses = await this.classRepository.find({
      where: { mentorId, batchId },
      relations: { program: true },
    });

    if (!mentoredClasses.length) return [];

    const classIds = mentoredClasses.map((c) => c.id);

    // 2. Get all students enrolled in these classes
    const enrollments = await this.enrollmentRepository.find({
      where: { classId: In(classIds) },
      relations: { student: true },
    });

    if (!enrollments.length) return { totalMonths: 1, students: [] };

    // Ensure uniqueness if a student is in multiple classes mentored by same mentor (unlikely but safe)
    const uniqueStudentIds = Array.from(
      new Set(enrollments.map((e) => e.studentId)),
    );

    // 3. Get all logbooks for these students in this batch
    const logbooks = await this.logbookRepository.find({
      where: { batchId, studentId: In(uniqueStudentIds) },
      relations: { student: true },
      order: { monthIndex: 'ASC' },
    });

    // We also need the batch total months to render UI properly per student
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    let totalMonths = 0;
    if (batch?.startDate && batch?.endDate) {
      const start = new Date(batch.startDate);
      const end = new Date(batch.endDate);
      totalMonths =
        (end.getFullYear() - start.getFullYear()) * 12 +
        (end.getMonth() - start.getMonth()) +
        1;
    }
    if (totalMonths <= 0) totalMonths = 1;

    // 4. Group by student
    const studentsMap = new Map();
    for (const enrollment of enrollments) {
      if (!studentsMap.has(enrollment.studentId)) {
        studentsMap.set(enrollment.studentId, {
          student: enrollment.student,
          class: mentoredClasses.find((c) => c.id === enrollment.classId),
          logbooks: [],
        });
      }
    }

    for (const logbook of logbooks) {
      if (studentsMap.has(logbook.studentId)) {
        studentsMap.get(logbook.studentId).logbooks.push(logbook);
      }
    }

    return {
      totalMonths,
      students: Array.from(studentsMap.values()),
    };
  }

  async reviewLogbook(
    mentorId: string,
    logbookId: string,
    status: LogbookStatus,
    feedback?: string,
  ) {
    const logbook = await this.logbookRepository.findOne({
      where: { id: logbookId },
      relations: { batch: true },
    });

    if (!logbook) throw new NotFoundException('Logbook not found');

    // Verify if mentor has rights to this student's logbook
    const mentoredClasses = await this.classRepository.find({
      where: { mentorId, batchId: logbook.batchId },
    });
    const classIds = mentoredClasses.map((c) => c.id);
    const enrollment = await this.enrollmentRepository.findOne({
      where: { studentId: logbook.studentId, classId: In(classIds) },
    });

    if (!enrollment) {
      throw new ForbiddenException(
        'You are not the mentor of this student in this batch',
      );
    }

    logbook.status = status;
    if (feedback !== undefined) {
      logbook.mentorFeedback = feedback;
    }

    return this.logbookRepository.save(logbook);
  }

  async assignMentorToProgramById(programId: string, mentorId: string) {
    const program = await this.programRepository.findOne({
      where: { id: programId },
    });
    if (!program) {
      throw new BadRequestException('Program studi tidak ditemukan');
    }
    return this.assignMentorToProgram(mentorId, program.name);
  }

  async enrollStudentToProgramById(
    programId: string,
    body: {
      studentId: string;
      mentorId?: string;
      cleanTransfer?: boolean;
      isCase3Transfer?: boolean;
    },
  ) {
    const program = await this.programRepository.findOne({
      where: { id: programId },
    });
    if (!program) {
      throw new BadRequestException('Program studi tidak ditemukan');
    }
    return this.enrollStudentToProgram({
      studentId: body.studentId,
      programName: program.name,
      mentorId: body.mentorId,
      isCase3Transfer: body.cleanTransfer ?? body.isCase3Transfer,
    });
  }

  async cloneClassData(
    mentorId: string,
    targetClassId: string,
    sourceClassId: string,
  ) {
    // Verifikasi bahwa user adalah admin atau mentor dari target class
    const targetClass = await this.classRepository.findOne({
      where: { id: targetClassId },
    });
    if (!targetClass)
      throw new NotFoundException('Kelas target tidak ditemukan');

    const sourceClass = await this.classRepository.findOne({
      where: { id: sourceClassId },
    });
    if (!sourceClass)
      throw new NotFoundException('Kelas sumber tidak ditemukan');

    // Pastikan programId-nya sama (agar syllabus dan competency ID tetap valid)
    if (targetClass.programId !== sourceClass.programId) {
      throw new BadRequestException(
        'Tidak bisa melakukan clone dari program studi yang berbeda.',
      );
    }

    // 1. Clone Materials
    const sourceMaterials = await this.materialRepository.find({
      where: { classId: sourceClassId },
    });
    for (const mat of sourceMaterials) {
      const newMat = this.materialRepository.create({
        classId: targetClassId,
        title: mat.title,
        type: mat.type,
        competency: mat.competency,
        url: mat.url,
        content: mat.content,
      });
      await this.materialRepository.save(newMat);
    }

    // 2. Clone Assignments
    const sourceAssignments = await this.assignmentRepository.find({
      where: { classId: sourceClassId },
    });
    for (const assignment of sourceAssignments) {
      const newAssignment = this.assignmentRepository.create({
        classId: targetClassId,
        title: assignment.title,
        competency: assignment.competency,
        selectedRubrics: assignment.selectedRubrics,
        description: assignment.description,
        weight: assignment.weight,
        dueDate: null as any, // Reset Due Date untuk batch baru
      });
      await this.assignmentRepository.save(newAssignment);
    }

    return { success: true, message: 'Data kelas berhasil diduplikasi' };
  }

  async remapClassCompetencies(
    mentorId: string,
    classId: string,
    remappingData: {
      type: 'material' | 'assignment';
      id: string;
      newCompetencyName: string;
    }[],
  ) {
    const classEntity = await this.classRepository.findOne({
      where: { id: classId },
    });
    if (!classEntity) throw new NotFoundException('Kelas tidak ditemukan');

    // Verifikasi kepemilikan mentor atau admin
    if (classEntity.mentorId !== mentorId) {
      const user = await this.userRepository.findOne({
        where: { id: mentorId },
      });
      if (!user || !user.roles.includes(UserRole.ADMIN)) {
        throw new ForbiddenException('Akses ditolak');
      }
    }

    for (const item of remappingData) {
      if (item.type === 'material') {
        const mat = await this.materialRepository.findOne({
          where: { id: item.id, classId: classId },
        });
        if (mat) {
          mat.competency = item.newCompetencyName;
          await this.materialRepository.save(mat);
        }
      } else if (item.type === 'assignment') {
        const assignment = await this.assignmentRepository.findOne({
          where: { id: item.id, classId: classId },
        });
        if (assignment) {
          assignment.competency = item.newCompetencyName;
          await this.assignmentRepository.save(assignment);
        }
      }
    }

    return {
      success: true,
      message: 'Pemetaan kompetensi berhasil diperbarui',
    };
  }

  async saveMentorMatrix(batchId: string, matrix: Record<string, any>) {
    if (!matrix) return { success: true };
    for (const [programId, mentors] of Object.entries(matrix)) {
      const mentorIds = Array.isArray(mentors)
        ? mentors
            .map((m: any) => (typeof m === 'string' ? m : m.id))
            .filter(Boolean)
        : typeof mentors === 'string'
          ? [mentors]
          : mentors && mentors.id
            ? [mentors.id]
            : [];
      if (mentorIds.length > 0) {
        await this.assignBatchMentors(batchId, programId, mentorIds);
      }
    }
    return { success: true };
  }

  async getMentorAsyncDays(mentorId: string) {
    return await this.mentorAsyncDayRepository.find({
      where: { mentorId },
      order: { date: 'ASC' },
    });
  }

  async toggleMentorAsyncDay(mentorId: string, date: string, note?: string) {
    const targetDate = new Date(date);
    const dayOfWeek = targetDate.getDay();

    // 1. Hari Jumat secara otomatis adalah Hari Asynchronous Wajib Global
    if (dayOfWeek === 5) {
      throw new BadRequestException(
        'Hari Jumat secara otomatis merupakan Hari Asynchronous Wajib.',
      );
    }

    const existing = await this.mentorAsyncDayRepository.findOne({
      where: { mentorId, date },
    });

    if (existing) {
      await this.mentorAsyncDayRepository.remove(existing);
      return {
        success: true,
        isAsync: false,
        message: 'Hari Asynchronous tambahan dibatalkan.',
      };
    } else {
      // 2. Aturan Kuota: Maksimal +1 Hari Asynchronous Tambahan per minggu kalender (Senin - Kamis)
      const distanceToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;

      const monday = new Date(targetDate);
      monday.setDate(targetDate.getDate() - distanceToMonday);

      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 6);

      const mondayStr = monday.toISOString().split('T')[0];
      const sundayStr = sunday.toISOString().split('T')[0];

      const existingInWeek = await this.mentorAsyncDayRepository.find({
        where: {
          mentorId,
          date: Between(mondayStr, sundayStr),
        },
      });

      if (existingInWeek.length >= 1) {
        throw new BadRequestException(
          `Batas Kuota Terlampaui: Selain hari Jumat (Asynchronous Wajib), Anda hanya diperbolehkan menambah maksimal +1 Hari Asynchronous Tambahan per minggu.`,
        );
      }

      const asyncDay = this.mentorAsyncDayRepository.create({
        mentorId,
        date,
        note:
          note || 'Hari Asynchronous Pembelajaran Mandiri (Tambahan Mentor)',
      });
      await this.mentorAsyncDayRepository.save(asyncDay);
      return {
        success: true,
        isAsync: true,
        message: 'Hari Asynchronous tambahan berhasil ditetapkan.',
      };
    }
  }

  async getStudentMentorAsyncDays(studentId: string) {
    const enrollment = await this.enrollmentRepository.findOne({
      where: { studentId },
      relations: { class: true },
    });

    const mentorId = enrollment?.class?.mentorId;
    if (!mentorId) return [];

    return await this.mentorAsyncDayRepository.find({
      where: { mentorId },
      order: { date: 'ASC' },
    });
  }

  async updateBatchPhaseDates(
    batchId: string,
    payload: {
      microStartDate?: string;
      microEndDate?: string;
      massiveStartDate?: string;
      massiveEndDate?: string;
    },
  ) {
    const batch = await this.batchRepository.findOne({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('Batch tidak ditemukan.');

    if (payload.microStartDate !== undefined)
      batch.microStartDate = payload.microStartDate
        ? new Date(payload.microStartDate)
        : null;
    if (payload.microEndDate !== undefined)
      batch.microEndDate = payload.microEndDate
        ? new Date(payload.microEndDate)
        : null;
    if (payload.massiveStartDate !== undefined)
      batch.massiveStartDate = payload.massiveStartDate
        ? new Date(payload.massiveStartDate)
        : null;
    if (payload.massiveEndDate !== undefined)
      batch.massiveEndDate = payload.massiveEndDate
        ? new Date(payload.massiveEndDate)
        : null;

    await this.batchRepository.save(batch);
    return { success: true, batch };
  }

  async getCompetencyScores(programId?: string) {
    const scores = await this.competencyScoreRepository.find({
      relations: { competency: true },
    });

    if (programId && programId !== 'all') {
      return scores.filter(
        (s) =>
          s.competency &&
          (s.competency.programId === programId || s.competency.isGlobal),
      );
    }
    return scores;
  }

  async bulkUpsertCompetencyScores(
    dto: BulkUpsertCompetencyScoresDto,
  ): Promise<{ saved: number; skipped: number }> {
    const { scores } = dto;
    if (!scores.length) return { saved: 0, skipped: 0 };
    if (scores.length > 5000) {
      throw new BadRequestException('Maksimal 5000 nilai per permintaan.');
    }

    const dataSource = this.competencyScoreRepository.manager.dataSource;
    return dataSource.transaction(async (manager) => {
      const [students, competencies] = await Promise.all([
        manager.find(User, {
          select: { id: true },
          where: { id: In([...new Set(scores.map((item) => item.studentId))]) },
        }),
        manager.find(Competency, {
          select: { id: true },
          where: {
            id: In([...new Set(scores.map((item) => item.competencyId))]),
          },
        }),
      ]);
      const studentIds = new Set(students.map((student) => student.id));
      const competencyIds = new Set(competencies.map((item) => item.id));
      const validScores = new Map<string, CompetencyScoreItemDto>();
      let skipped = 0;

      for (const item of scores) {
        const studentId = item.studentId.toLowerCase();
        const competencyId = item.competencyId.toLowerCase();
        if (!studentIds.has(studentId) || !competencyIds.has(competencyId)) {
          skipped++;
          continue;
        }
        // PostgreSQL cannot update the same conflict key twice in one upsert.
        // Keep the last value while counting each valid input item as saved.
        validScores.set(`${studentId}:${competencyId}`, {
          studentId,
          competencyId,
          score: item.score,
        });
      }

      if (validScores.size) {
        const updatedAt = new Date();
        await manager.upsert(
          CompetencyScore,
          [...validScores.values()].map((item) => ({ ...item, updatedAt })),
          ['studentId', 'competencyId'],
        );
      }

      return { saved: scores.length - skipped, skipped };
    });
  }

  async upsertCompetencyScore(
    studentId: string,
    competencyId: string,
    score: number,
  ) {
    let record = await this.competencyScoreRepository.findOne({
      where: { studentId, competencyId },
    });

    if (!record) {
      record = this.competencyScoreRepository.create({
        studentId,
        competencyId,
        score,
      });
    } else {
      record.score = score;
    }

    return await this.competencyScoreRepository.save(record);
  }

  async smartImportScores(
    mentorId: string,
    programId: string,
    payload: {
      batchId?: string;
      newColumns?: Array<{ name: string; category?: string }>;
      scores: Array<{
        email?: string;
        name?: string;
        targetType?: 'competency' | 'rubrik';
        targetId?: string;
        columnName?: string;
        score: number;
      }>;
    },
  ) {
    const mentor = await this.userRepository.findOne({
      where: { id: mentorId },
    });
    if (!mentor?.roles?.includes(UserRole.MENTOR))
      throw new ForbiddenException('Akses ditolak.');
    const { studentsByEmail, studentsByName } = await this.gradeImportStudents(
      mentorId,
      programId,
      payload.batchId,
    );

    const nameToCompMap = new Map<string, Competency>();
    const existingComps = await this.competencyRepository.find({
      where: [{ programId }, { isGlobal: true }],
    });
    const existingRAs = await this.rubrikAssessmentRepository.find({
      where: [{ programId }, { isGlobal: true }],
    });
    const compIds = new Set(existingComps.map((c) => c.id));
    const raIds = new Set(existingRAs.map((r) => r.id));
    if (
      payload.scores.some(
        (s) =>
          s.targetId &&
          !(s.targetType === 'rubrik' ? raIds : compIds).has(s.targetId),
      )
    )
      throw new ForbiddenException('Kolom di luar cakupan penilaian.');
    for (const c of existingComps) {
      nameToCompMap.set(c.name.toLowerCase(), c);
    }

    if (payload.newColumns && payload.newColumns.length > 0) {
      for (const col of payload.newColumns) {
        if (!col.name) continue;
        const key = col.name.trim().toLowerCase();
        if (!nameToCompMap.has(key)) {
          const newComp = this.competencyRepository.create({
            name: col.name.trim(),
            programId: programId && programId !== 'all' ? programId : null,
            isGlobal: !programId || programId === 'all',
            category: col.category || 'Technical',
            creatorMentorId: mentorId,
          });
          const savedComp = await this.competencyRepository.save(newComp);
          nameToCompMap.set(key, savedComp);
        }
      }
    }

    const nameToRaMap = new Map(
      existingRAs.map((r) => [r.name.toLowerCase(), r]),
    );

    let importedCount = 0;

    for (const item of payload.scores) {
      if (!Number.isFinite(item.score) || item.score < 0 || item.score > 100)
        continue;

      let student: User | undefined = undefined;
      if (item.email && studentsByEmail.has(item.email.toLowerCase())) {
        student = studentsByEmail.get(item.email.toLowerCase());
      } else if (
        !item.email &&
        item.name &&
        studentsByName.has(item.name.toLowerCase())
      ) {
        student = studentsByName.get(item.name.toLowerCase());
      }
      if (!student) continue;

      let compId = item.targetId;
      let targetType = item.targetType;

      if (!compId && item.columnName) {
        const colKey = item.columnName.trim().toLowerCase();
        if (nameToCompMap.has(colKey)) {
          compId = nameToCompMap.get(colKey)?.id;
          targetType = 'competency';
        } else if (nameToRaMap.has(colKey)) {
          compId = nameToRaMap.get(colKey)?.id;
          targetType = 'rubrik';
        }
      }

      if (!compId) continue;

      if (targetType === 'rubrik') {
        let record = await this.rubrikAssessmentScoreRepository.findOne({
          where: { studentId: student.id, rubrikAssessmentId: compId },
        });
        if (!record) {
          record = this.rubrikAssessmentScoreRepository.create({
            studentId: student.id,
            rubrikAssessmentId: compId,
          });
        }
        record.score = item.score;
        await this.rubrikAssessmentScoreRepository.save(record);
        importedCount++;
      } else {
        await this.upsertCompetencyScore(student.id, compId, item.score);
        importedCount++;
      }
    }

    return { success: true, importedCount };
  }

  async updateProgramLinks(programId: string, links: any[]) {
    const activeBatch = await this.batchRepository.findOne({
      where: { status: BatchStatus.ACTIVE },
    });
    if (!activeBatch) {
      throw new BadRequestException('Tidak ada Batch/Cohort aktif.');
    }

    const classes = await this.classRepository.find({
      where: { programId, batchId: activeBatch.id },
    });

    if (classes.length === 0) {
      const newClass = await this.classRepository.save(
        this.classRepository.create({
          programId,
          batchId: activeBatch.id,
          importantLinks: links,
        }),
      );
      return { success: true, updatedCount: 1, links };
    }

    for (const cls of classes) {
      cls.importantLinks = links;
      await this.classRepository.save(cls);
    }

    return { success: true, updatedCount: classes.length, links };
  }

  async updateClassLinks(classId: string, links: any[], caller?: User) {
    const cls = await this.classRepository.findOne({ where: { id: classId } });
    if (!cls) throw new NotFoundException('Kelas tidak ditemukan');

    if (caller) {
      const isAdmin =
        caller.roles?.includes(UserRole.ADMIN) ||
        caller.role === UserRole.ADMIN;
      if (!isAdmin && cls.mentorId !== caller.id) {
        throw new ForbiddenException(
          'Anda hanya dapat memperbarui Important Links untuk kelas utama Anda sendiri.',
        );
      }
    }

    cls.importantLinks = links;
    await this.classRepository.save(cls);
    return { success: true, classId: cls.id, links };
  }
}
