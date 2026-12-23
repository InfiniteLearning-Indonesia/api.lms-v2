import { Test, TestingModule } from '@nestjs/testing';
import { ClassesController } from './classes.controller';
import { ClassesService } from './classes.service';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';

describe('ClassesController', () => {
  let controller: ClassesController;
  const classesService = { findBatchRecapClasses: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ClassesController],
      providers: [{ provide: ClassesService, useValue: classesService }],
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
    ['program', true],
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
});
