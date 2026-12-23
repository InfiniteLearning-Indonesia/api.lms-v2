import { Test, TestingModule } from '@nestjs/testing';
import { ClassesController } from './classes.controller';
import { ClassesService } from './classes.service';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard';
import { AttendanceService } from '../attendance/attendance.service';
import { ForbiddenException } from '@nestjs/common';
import { RolesGuard } from '../auth/guards/roles.guard';

describe('ClassesController', () => {
  let controller: ClassesController;
  const classesService = {
    findBatchRecapClasses: jest.fn(),
    findProgramGradebook: jest.fn(),
    assertGradeWriteAccess: jest.fn(),
    upsertCompetencyScore: jest.fn(),
    bulkUpsertCompetencyScores: jest.fn(),
  };
  const attendanceService = { getBatchPhaseAttendanceScores: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ClassesController],
      providers: [
        { provide: ClassesService, useValue: classesService },
        { provide: AttendanceService, useValue: attendanceService },
      ],
    })
      .overrideGuard(SessionAuthGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<ClassesController>(ClassesController);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it.each([
    [undefined, false],
    ['', false],
    ['Program', false],
    ['other', false],
  ])('opts into program recap only for view=%s', async (view, programView) => {
    const user = { id: 'mentor-1', roles: ['mentor'] };
    const result = [{ id: 'class-1', enrolledStudents: [] }];
    classesService.findBatchRecapClasses.mockResolvedValue(result);

    await expect(
      controller.getBatchRecapClasses('batch-1', { user }, view),
    ).resolves.toBe(result);
    expect(classesService.findBatchRecapClasses).toHaveBeenCalledWith(
      'batch-1',
      user,
      programView,
    );
  });
  it('returns attendance only for the authorized display roster after scope validation', async () => {
    classesService.findProgramGradebook.mockResolvedValue({
      students: [{ id: 'web' }],
    });
    attendanceService.getBatchPhaseAttendanceScores.mockResolvedValue({
      scores: { web: { microScore: 87 }, ai: { microScore: 99 } },
      phaseDates: {},
    });
    const user = { id: 'mentor' };
    await expect(
      controller.getBatchRecapClasses(
        'batch',
        { user },
        'program',
        'web-program',
      ),
    ).resolves.toEqual({
      students: [{ id: 'web' }],
      attendanceScores: { web: { microScore: 87 } },
      phaseDates: {},
    });
    expect(classesService.findProgramGradebook).toHaveBeenCalledWith(
      'batch',
      user,
      'web-program',
    );
    expect(classesService.findBatchRecapClasses).not.toHaveBeenCalled();
  });

  it('never loads attendance after denied program access', async () => {
    classesService.findProgramGradebook.mockRejectedValueOnce(
      new ForbiddenException(),
    );
    await expect(
      controller.getBatchRecapClasses('batch', { user: {} }, 'program', 'ai'),
    ).rejects.toThrow(ForbiddenException);
    expect(
      attendanceService.getBatchPhaseAttendanceScores,
    ).not.toHaveBeenCalled();
  });

  it.each(['single', 'bulk'])(
    'checks write scope before a %s write',
    async (mode) => {
      const body = {
        studentId: 'display-only',
        competencyId: 'column',
        score: 80,
        batchId: 'batch',
        programId: 'web',
      };
      classesService.assertGradeWriteAccess.mockRejectedValueOnce(
        new ForbiddenException(),
      );
      await expect(
        mode === 'single'
          ? controller.upsertCompetencyScore({ user: {} }, body)
          : controller.bulkUpsertCompetencyScores(
              { user: {} },
              { ...body, scores: [body] },
            ),
      ).rejects.toThrow(ForbiddenException);
      expect(classesService.upsertCompetencyScore).not.toHaveBeenCalled();
      expect(classesService.bulkUpsertCompetencyScores).not.toHaveBeenCalled();
    },
  );
});
