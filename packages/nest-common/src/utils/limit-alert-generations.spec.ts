import type { LimitAlertDimension } from '@synapsedesk/contracts';
import {
  LimitAlertGenerations,
  type LimitAlertGenerationTable,
} from './limit-alert-generations';

describe('LimitAlertGenerations', () => {
  const SEATS = 'seats' as LimitAlertDimension;
  const STORAGE = 'storage' as LimitAlertDimension;

  /** One tenant's rows, as its scoped delegate sees them. */
  const table = (): LimitAlertGenerationTable => {
    const rows = new Map<string, number>();
    return {
      findUnique: ({ where }) => {
        const found = rows.get(where.organizationId_dimension.dimension);
        return Promise.resolve(
          found === undefined ? null : { generation: found },
        );
      },
      upsert: ({ where, create, update }) => {
        const { dimension } = where.organizationId_dimension;
        const found = rows.get(dimension);
        const generation =
          found === undefined
            ? create.generation
            : found + update.generation.increment;
        rows.set(dimension, generation);
        return Promise.resolve({ generation });
      },
      deleteMany: () => Promise.resolve(rows.clear()),
    };
  };
  const build = () => {
    const tables = new Map<string, LimitAlertGenerationTable>();
    return new LimitAlertGenerations((organizationId) => {
      const own = tables.get(organizationId) ?? table();
      tables.set(organizationId, own);
      return own;
    });
  };

  it('**counts each dimension’s recoveries, from zero**, a tenant’s apart from another’s', async () => {
    const generations = build();

    await expect(generations.read('org-1', SEATS)).resolves.toBe(0);
    await expect(generations.bump('org-1', SEATS)).resolves.toBe(1);
    await expect(generations.bump('org-1', SEATS)).resolves.toBe(2);

    await expect(generations.read('org-1', SEATS)).resolves.toBe(2);
    await expect(generations.read('org-1', STORAGE)).resolves.toBe(0);
    await expect(generations.read('org-2', SEATS)).resolves.toBe(0);
  });

  it('**names the row it creates**, and reads the one it means', async () => {
    const upsert = jest.fn().mockResolvedValue({ generation: 1 });
    const findUnique = jest.fn().mockResolvedValue(null);
    const generations = new LimitAlertGenerations(
      () => ({ upsert, findUnique }) as never,
    );
    const where = {
      organizationId_dimension: { organizationId: 'org-1', dimension: SEATS },
    };

    await generations.bump('org-1', SEATS);
    await generations.read('org-1', SEATS);

    expect(upsert).toHaveBeenCalledWith({
      where,
      create: { organizationId: 'org-1', dimension: SEATS, generation: 1 },
      update: { generation: { increment: 1 } },
      select: { generation: true },
    });
    expect(findUnique).toHaveBeenCalledWith({
      where,
      select: { generation: true },
    });
  });

  it('forgets a deleted tenant’s, and nobody else’s', async () => {
    const generations = build();
    await generations.bump('org-1', SEATS);
    await generations.bump('org-2', SEATS);

    await generations.clear('org-1');

    await expect(generations.read('org-1', SEATS)).resolves.toBe(0);
    await expect(generations.read('org-2', SEATS)).resolves.toBe(1);
  });
});
