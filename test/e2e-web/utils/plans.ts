import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient as AuthPrisma } from '../../../services/auth-service/src/generated/prisma/client';
import { databaseUrl } from './support';

/** Runs `use` with auth-service's database, disconnecting after. */
async function withAuth<T>(
  use: (prisma: AuthPrisma) => Promise<T>,
): Promise<T> {
  const prisma = new AuthPrisma({
    adapter: new PrismaPg({ connectionString: databaseUrl('auth-service') }),
  });
  try {
    return await use(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Retires the plans with these names as the product's `deletePlan` does
 * (`deletedAt`, inactive), directly, so it works whoever is still on them.
 * Postgres outlives a run, and a live plan a row made joins the catalog
 * every later run, and `seed:demo`, reads.
 *
 * @example await retirePlans(['Team 1797000000000'])
 */
export function retirePlans(names: readonly string[]): Promise<number> {
  if (names.length === 0) return Promise.resolve(0);
  return withAuth(async (prisma) => {
    const { count } = await prisma.subscriptionPlan.updateMany({
      where: { name: { in: [...names] }, deletedAt: null },
      data: { deletedAt: new Date(), isActive: false },
    });
    return count;
  });
}

/** Names of plans created since `since` that are still live. */
export function livePlansCreatedSince(since: Date): Promise<string[]> {
  return withAuth(async (prisma) =>
    (
      await prisma.subscriptionPlan.findMany({
        where: { createdAt: { gte: since }, deletedAt: null },
        select: { name: true },
        orderBy: { createdAt: 'asc' },
      })
    ).map((plan) => plan.name),
  );
}
