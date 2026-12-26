import type { LimitAlertDimension } from '@synapsedesk/contracts';
import type { GenerationStore } from './limit-alert-publisher';

type GenerationKey = {
  organizationId_dimension: {
    organizationId: string;
    dimension: LimitAlertDimension;
  };
};

/**
 * What the store needs from Prisma's `limitAlertGeneration`, declared by hand
 * for the reason `JobRunStore` is: each service generates its own client.
 */
export interface LimitAlertGenerationTable {
  findUnique(args: {
    where: GenerationKey;
    select: { generation: true };
  }): Promise<{ generation: number } | null>;

  upsert(args: {
    where: GenerationKey;
    create: {
      organizationId: string;
      dimension: LimitAlertDimension;
      generation: number;
    };
    update: { generation: { increment: number } };
    select: { generation: true };
  }): Promise<{ generation: number }>;

  deleteMany(args: object): Promise<unknown>;
}

/**
 * The durable half of the limit alarm: how many times each dimension of a
 * tenant has recovered. It is part of the alert's event id, so a crossing after
 * a recovery is a new alert.
 *
 * Each service binds it to its own table, for the dimensions it counts.
 *
 * @example new LimitAlertGenerations((organizationId) =>
 *   prisma.scoped(systemContext(organizationId)).limitAlertGeneration)
 */
export class LimitAlertGenerations implements GenerationStore {
  constructor(
    private readonly tableOf: (
      organizationId: string,
    ) => LimitAlertGenerationTable,
  ) {}

  /** Zero for a tenant that has never recovered. */
  async read(
    organizationId: string,
    dimension: LimitAlertDimension,
  ): Promise<number> {
    const row = await this.tableOf(organizationId).findUnique({
      where: { organizationId_dimension: { organizationId, dimension } },
      select: { generation: true },
    });

    return row?.generation ?? 0;
  }

  /** Increments and returns the new value. */
  async bump(
    organizationId: string,
    dimension: LimitAlertDimension,
  ): Promise<number> {
    // One statement: two recoveries that each read, then wrote, would share a
    // generation, and so an event id.
    const row = await this.tableOf(organizationId).upsert({
      where: { organizationId_dimension: { organizationId, dimension } },
      create: { organizationId, dimension, generation: 1 },
      update: { generation: { increment: 1 } },
      select: { generation: true },
    });

    return row.generation;
  }

  /** Deletes everything this tenant has: for a HARD delete, never offboarding. */
  async clear(organizationId: string): Promise<void> {
    // A soft-deleted tenant can be restored with its notifications still there:
    // a counter back at 0 would reuse their event ids, and its alerts would be
    // dropped as duplicates.
    await this.tableOf(organizationId).deleteMany({});
  }
}
