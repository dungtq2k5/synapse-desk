import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import type { CallerContext } from '@synapsedesk/contracts';
import {
  tenantExtension,
  type TenantRule,
  type UnscopedReason,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';
import { Prisma, PrismaClient } from '../../generated/prisma/client';
import { AMBIGUOUS, RELATIONS } from './relations.generated';

/**
 * How each model reaches its tenant. `satisfies` holds it complete: a new
 * model fails to compile until it has a rule.
 */
export const TENANT_RULES = {
  Document: { kind: 'tenant' },
  DepartmentDocument: {
    kind: 'through',
    where: (organizationId) => ({ document: { organizationId } }),
  },
  DocumentChunk: { kind: 'tenant' },
  IngestionJob: { kind: 'tenant' },
  DocumentFlag: { kind: 'tenant' },
  ConflictVerdict: { kind: 'tenant' },
  AiGeneration: { kind: 'tenant' },
  AiGenerationDailyStat: { kind: 'tenant' },
  AiTranscription: { kind: 'tenant' },
  LimitAlertGeneration: { kind: 'tenant' },
  JobRun: { kind: 'none' },
  ProjectionCursor: { kind: 'none' },
} satisfies Record<Prisma.ModelName, TenantRule>;

/** The tenant-scoped client `scoped()` returns. */
export type ScopedClient = ReturnType<PrismaService['scoped']>;

/** The `tx` an interactive transaction on the scoped client hands its callback. */
export type ScopedTransaction = Parameters<
  Extract<
    Parameters<ScopedClient['$transaction']>[0],
    (...args: never[]) => unknown
  >
>[0];

/**
 * ingestion-service's own Prisma client, against its own database.
 *
 * Deliberately NOT shared with auth-service's: this is a different physical
 * Postgres, which is the whole reason cross-service ids carry no foreign key.
 * The two clients are generated from two schemas and are not interchangeable.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  constructor(configService: ConfigService, coordinator: ShutdownCoordinator) {
    super({
      adapter: new PrismaPg({
        connectionString: configService.getOrThrow<string>('DATABASE_URL'),
      }),
    });
    // Closed after the servers stop accepting and the work has stopped, and
    // before the Redis clients (`ShutdownCoordinator`).
    coordinator.register('database', 'prisma', () => this.$disconnect());
  }

  /**
   * This client bound to the caller's tenant: every query on a tenant-owned
   * model carries it. A system caller (`systemContext(orgId)`) is scoped like
   * anyone else; a Super Admin gets no tenant filter.
   *
   * @example await this.prisma.scoped(context).document.findMany()
   */
  scoped(context: CallerContext) {
    return this.$extends(
      tenantExtension(
        TENANT_RULES,
        { relations: RELATIONS, ambiguous: AMBIGUOUS },
        context,
      ),
    );
  }

  /**
   * The bare client, for what crosses tenants by design. `reason` comes from
   * a closed list, and the guard in `packages/repo-guards` holds which files may
   * call this.
   */
  unscoped(reason: UnscopedReason): PrismaClient {
    void reason;
    return this;
  }

  async onModuleInit() {
    await this.$connect();
  }
}
