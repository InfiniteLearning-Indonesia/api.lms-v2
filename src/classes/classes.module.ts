import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ClassesService } from './classes.service';
import { ClassesController } from './classes.controller';
import { CertificateIssuanceService } from './certificate-issuance.service';
import { CertificateIssuance } from './entities/certificate-issuance.entity';
import { Program } from './entities/program.entity';
import { Batch } from './entities/batch.entity';
import { Class } from './entities/class.entity';
import { ProgramHead } from './entities/program-head.entity';
import { Enrollment } from './entities/enrollment.entity';
import { Material } from './entities/material.entity';
import { Assignment } from './entities/assignment.entity';
import { Competency } from './entities/competency.entity';
import { ProgramCompetency } from './entities/program-competency.entity';
import { RubrikAssessment } from './entities/rubrik-assessment.entity';
import { RubrikAssessmentScore } from './entities/rubrik-assessment-score.entity';
import { Submission } from './entities/submission.entity';
import { Logbook } from './entities/logbook.entity';
import { MentorAsyncDay } from './entities/mentor-async-day.entity';
import { CompetencyScore } from './entities/competency-score.entity';
import { User } from '../users/entities/user.entity';
import { UsersModule } from '../users/users.module';

import { AiEvaluatorService } from './services/ai-evaluator.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Program,
      Batch,
      Class,
      ProgramHead,
      Enrollment,
      CertificateIssuance,
      Material,
      Assignment,
      Competency,
      ProgramCompetency,
      RubrikAssessment,
      RubrikAssessmentScore,
      CompetencyScore,
      Submission,
      Logbook,
      MentorAsyncDay,
      User,
    ]),
    UsersModule,
    AttendanceModule,
  ],
  controllers: [ClassesController],
  providers: [ClassesService, AiEvaluatorService, CertificateIssuanceService],
  exports: [ClassesService, AiEvaluatorService],
})
export class ClassesModule {}
