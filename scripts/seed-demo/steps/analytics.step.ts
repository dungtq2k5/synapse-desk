import { toIsoDay } from '@synapsedesk/contracts';
/**
 * @file The rollups over what the earlier steps wrote, so Analytics shows it.
 *
 * Last in the order: it reads every other step's rows. The dashboards read
 * daily rollups, not the rows, so the seed backfills both jobs for its own
 * organizations, then runs `ledger-daily` once for the document usage and
 * quality flags. Through the gateway as the Super Admin, the one surface that
 * runs a job by hand; with nothing listening the seed still succeeds and says
 * what to run.
 */

import { tenantsOf, type SeedStep } from '../registry';
import { GATEWAY, signIn, type Call } from '../super-admin';

/** Days back the backfill covers: past the 90 the ticket history spans. */
const BACKFILL_DAYS = 92;

const day = (offset: number) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return toIsoDay(date);
};

export const analyticsStep: SeedStep = {
  service: 'analytics',
  run: async (context) => {
    const tenants = tenantsOf(context);
    const lines = [
      `backfill analytics-daily and ledger-daily, ${day(-BACKFILL_DAYS)}..${day(0)}, for ${tenants.length} organizations; then run ledger-daily`,
    ];
    if (!context.apply) return lines;

    let call: Call;
    try {
      call = await signIn();
    } catch (error) {
      // Nothing listening is a seed run without the stack, and still a seed.
      if (error instanceof TypeError) {
        lines.push(
          `No gateway at ${GATEWAY}: the dashboards stay empty until the nightly jobs, or re-run with the stack up: npm run seed:demo -- --apply --only=analytics`,
        );
        return lines;
      }
      throw error;
    }
    for (const tenant of tenants) {
      for (const job of ['analytics-daily', 'ledger-daily']) {
        await call(`/platform/jobs/${job}/backfill`, {
          from: day(-BACKFILL_DAYS),
          to: day(0),
          reason: 'Demo seed history',
          organizationId: tenant.organizationId,
        });
      }
    }
    await call('/platform/jobs/ledger-daily/run', {
      reason: 'Demo seed history',
    });
    lines.push('done');
    return lines;
  },
};
