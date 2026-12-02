import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ShutdownCoordinator } from '@synapsedesk/nest-common';
import { PrismaService } from './prisma.service';

describe('PrismaService', () => {
  let service: PrismaService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrismaService,
        {
          // The adapter only parses this string at construction — it does not
          // dial the database until a query runs — so the suite stays offline.
          provide: ConfigService,
          useValue: {
            getOrThrow: () => 'postgresql://user:pass@localhost:5432/test',
          },
        },
        { provide: ShutdownCoordinator, useValue: new ShutdownCoordinator(0) },
      ],
    }).compile();

    service = module.get<PrismaService>(PrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});
