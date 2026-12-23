import { Test, TestingModule } from '@nestjs/testing';
import { ClassesController } from './classes.controller';
import { ClassesService } from './classes.service';
import { CertificateIssuanceService } from './certificate-issuance.service';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';


describe('ClassesController', () => {
  let controller: ClassesController;
  const issuance = { roster: jest.fn(), draft: jest.fn(), sync: jest.fn() };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ClassesController],
      providers: [
        { provide: ClassesService, useValue: {} },
        { provide: CertificateIssuanceService, useValue: issuance },
      ],
    })
      .overrideGuard(SessionAuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(RolesGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<ClassesController>(ClassesController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('dispatches all three certificate admin operations in the selected scope', () => {
    const scope = { batchId: 'batch', programId: 'program' };
    const req = { user: { id: 'admin' } };
    const draft = { kind: 'magang' as const, number: '0007/TEST', expectedVersion: 0 };
    const sync = { revision: 'a'.repeat(64), confirmReplacement: false };
    controller.certificateRoster('batch', 'program', req);
    controller.saveCertificateDraft('batch', 'program', 'student', draft, req);
    controller.syncCertificateNumbers('batch', 'program', sync, req);
    expect(issuance.roster).toHaveBeenCalledWith(scope, 'admin');
    expect(issuance.draft).toHaveBeenCalledWith(scope, 'admin', 'student', draft);
    expect(issuance.sync).toHaveBeenCalledWith(scope, 'admin', sync);
    for (const handler of [controller.certificateRoster, controller.saveCertificateDraft, controller.syncCertificateNumbers]) {
      expect(Reflect.getMetadata('roles', handler)).toEqual(['admin']);
    }
  });
});
