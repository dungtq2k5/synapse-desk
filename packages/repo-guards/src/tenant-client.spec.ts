/**
 * @file **Every query on a tenant-owned table goes through the scoped client**,
 * or through the bare one on purpose, in a file this registry names.
 *
 * Scans each Prisma service's `src/` from the code toward the registry, so a
 * new file that reaches the bare client or a new raw query fails here naming
 * the file:
 *
 * - **direct use**: `prisma.<anything>` other than `scoped(…)` and
 *   `unscoped(…)`, in a service that has moved to the scoped client
 *   (`MIGRATED`). `PrismaService` itself is the one file that may;
 * - **`unscoped(…)`** outside the files listed for that service;
 * - **raw SQL** (`$queryRaw`, `$executeRaw`, their `Unsafe` forms) outside the
 *   files listed for that service: the tenant extension can't see it, so each
 *   one is a reviewed decision;
 * - nested writes are the extension's own: nest-common's tenant client walks
 *   them and scopes each to its target's tenant.
 */

import { stripComments } from '@synapsedesk/testing/strip-comments';
import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

type Service = 'auth' | 'ticket' | 'ingestion' | 'notification';

/** Services whose code has moved to `scoped(context)`: no direct use left. */
const MIGRATED = new Set<Service>([
  'notification',
  'ingestion',
  'ticket',
  'auth',
]);

/** Per service: the files that may call `unscoped(…)`. */
const UNSCOPED: Record<Service, readonly string[]> = {
  auth: [
    'auth/auth.service.ts',
    'auth/two-factor-auth.service.ts',
    'billing/dunning.service.ts',
    'billing/entitlement-writer.service.ts',
    'billing/plan-admin.service.ts',
    'billing/plan-catalog.service.ts',
    'billing/plan-change.service.ts',
    'finance/finance.service.ts',
    'invitations/invitations.service.ts',
    'job-runs/job-runs.module.ts',
    'ops/ops.module.ts',
    'organizations/allowlist-cleanup.service.ts',
    'organizations/organizations.service.ts',
    'otp/otp.service.ts',
    'platform/platform.service.ts',
    'prisma/database.seeder.ts',
    'roles/roles.service.ts',
    'sessions/expired-records.job.ts',
    'sessions/sessions.service.ts',
    'users/expired-lock.sweep.ts',
    'users/users.service.ts',
  ],
  ticket: [
    'analytics/export.processor.ts',
    'analytics/export.service.ts',
    'analytics/ticket-rollup.job.ts',
    'audit/audit-read.service.ts',
    'audit/audit.consumer.ts',
    'job-runs/job-runs.module.ts',
    'ops/ops.module.ts',
    'prisma/database.seeder.ts',
    'scheduler/outage-retries.ts',
    // The minute's hand-over of lost answers, across every tenant.
    'messages/messages.service.ts',
    // The minute's repeat of escalations the broker didn't take.
    'tickets/tickets.service.ts',
    // The hourly sweep of old question claims, across every tenant.
    'scheduler/scheduler.processor.ts',
  ],
  ingestion: [
    'services/ingestion-service/src/ai-reembed.ts',
    'analytics/ai-generation-rollup.job.ts',
    'ingestion/conflict-check.service.ts',
    'ingestion/ingestion-reconcile.sweep.ts',
    'ingestion/ingestion.processor.ts',
    'ingestion/scope-reconcile.sweep.ts',
    'ingestion/scope-writer.service.ts',
    'job-runs/job-runs.module.ts',
    'ops/ops.module.ts',
    'platform/platform.service.ts',
    'prisma/database.seeder.ts',
    'qdrant/qdrant.service.ts',
    'scheduled/chunk-usage.projection.ts',
    'scheduled/discarded-draft.sweep.ts',
    'scheduled/document-flag-writer.ts',
    'scheduled/quota-reconciliation.job.ts',
    'scheduler/ledger-daily.sequence.ts',
  ],
  notification: [
    'prisma/database.seeder.ts',
    'job-runs/job-runs.module.ts',
    'ops/ops.module.ts',
    'push/device-token.service.ts',
    'webhooks/webhook-delivery.processor.ts',
    'webhooks/webhook-retention.job.ts',
    'inbound-email/inbound-rejection.consumer.ts',
  ],
};

/** Per service: the files that may hold raw SQL. */
const RAW_SQL: Record<Service, readonly string[]> = {
  auth: [
    'prisma/database.seeder.ts',
    'finance/finance.service.ts',
    // A tenant's roles ordered by its own holders, which Prisma can't express.
    'roles/roles.service.ts',
    // A refresh's rotation and its re-answer window, both on the database's
    // clock (`now()`), which Prisma has no call for; `device_sessions` is a
    // user's, not a tenant's.
    'auth/auth.service.ts',
    // The sweep that clears sealed successors past that window, on the same clock.
    'sessions/expired-records.job.ts',
    // The address's advisory lock, which Prisma has no call for. Outside
    // `src/modules/`, so named by its full path.
    'services/auth-service/src/common/utils/account-cap.ts',
  ],
  ticket: [
    'prisma/database.seeder.ts',
    'feedback/feedback.service.ts',
    'tickets/tickets.service.ts',
    // A stale question claim taken over on the database's clock (`now()`),
    // the one `claimed_at` was written with, which Prisma has no call for.
    'tickets/create-claims.ts',
    // A lost answer: anti-joins on the thread, and the ticket's row lock.
    'messages/lost-answers.ts',
    // The unsent-files sweep: one DELETE … RETURNING, so an object is deleted
    // only with its own row, on the database's clock.
    'attachment-binder/attachment-binder.ts',
    'analytics/analytics.service.ts',
    'analytics/ticket-rollup.job.ts',
  ],
  ingestion: [
    'prisma/database.seeder.ts',
    'scheduled/chunk-usage.projection.ts',
    'analytics/ai-generation-rollup.job.ts',
    'analytics/ai-analytics.service.ts',
    'scheduler/ledger-daily.sequence.ts',
    'ingestion/scope-reconcile.sweep.ts',
  ],
  notification: [
    'prisma/database.seeder.ts',
    'in-app/in-app-notification.service.ts',
    'feed/feed.service.ts',
  ],
};

const SERVICES = Object.keys(RAW_SQL) as Service[];

/** `src/modules/` relative paths, the registry's spelling. */
const MODULES = (service: Service) =>
  `services/${service}-service/src/modules/`;

function sources(service: Service) {
  return readListed(
    repoFiles(`services/${service}-service/src`).filter(
      (path) =>
        path.endsWith('.ts') &&
        !path.endsWith('.spec.ts') &&
        !path.includes('/generated/'),
    ),
  ).map((file) => ({
    path: file.path,
    short: file.path.replace(MODULES(service), ''),
    code: stripComments(file.text),
  }));
}

describe.each(SERVICES)(
  '%s-service and the tenant-scoped client',
  (service) => {
    const files = sources(service);

    it('**no direct use of the bare client** once the service has moved', () => {
      if (!MIGRATED.has(service)) return;

      const found = files
        .filter((file) => !file.short.endsWith('prisma/prisma.service.ts'))
        .flatMap((file) =>
          [
            // `this.prisma` used any way but `.scoped(…)` / `.unscoped(…)`:
            // a call, or the bare client passed along as a value.
            ...file.code.matchAll(
              /\bthis\.prisma\b(?!\s*\.\s*(?:scoped|unscoped)\()(?:\s*\.\s*[$\w]+)?/gu,
            ),
            // Any other client named `prisma` (a factory's parameter).
            ...file.code.matchAll(
              /(?<![\w/$.])prisma\s*\.\s*(?!scoped\(|unscoped\()[$A-Za-z]\w*/gu,
            ),
          ].map((match) => `${file.short}: ${match[0].replace(/\s+/gu, '')}`),
        );

      expect(found).toEqual([]);
    });

    it('**`unscoped(…)`** appears only in the files listed for it', () => {
      const found = files
        .filter((file) => /\.unscoped\(/u.test(file.code))
        .map((file) => file.short)
        .filter((short) => !UNSCOPED[service].includes(short));

      expect(found).toEqual([]);
    });

    it('**raw SQL** appears only in the files listed for it', () => {
      const found = files
        .filter((file) => /\$(?:queryRaw|executeRaw)/u.test(file.code))
        .map((file) => file.short)
        .filter((short) => !RAW_SQL[service].includes(short));

      expect(found).toEqual([]);
    });

    it('**every registry entry still points at something**, so the lists can only shrink honestly', () => {
      const stale = [
        ...UNSCOPED[service].filter(
          (short) =>
            !files.some(
              (f) => f.short === short && /\.unscoped\(/u.test(f.code),
            ),
        ),
        ...RAW_SQL[service].filter(
          (short) =>
            !files.some(
              (f) =>
                f.short === short && /\$(?:queryRaw|executeRaw)/u.test(f.code),
            ),
        ),
      ];

      expect(stale).toEqual([]);
    });
  },
);
