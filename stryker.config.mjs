/**
 * StrykerJS mutation testing for ONE package's Jest suite, named by
 * `MUTATION_PACKAGE` (the `mutation:<package>` scripts set it).
 *
 * Stryker runs from the repository root because the package's Jest config
 * reaches up to `jest.config.base.ts` and `packages/testing`; `ignorePatterns`
 * copies only what the suite reads into the sandbox. The sandbox lives outside
 * the checkout, in `~/.cache/synapsedesk-stryker`, so Syncthing never sees the
 * copies. Reports, and the incremental file, go to `reports/mutation/<package>/`.
 *
 * @example MUTATION_PACKAGE=contracts npx stryker run
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Each package: what its suite reads outside its own directory (the sandbox
 * allowlist), what it does not mutate beyond specs and barrels, with the
 * reason beside it, and its floor, the score under which a run fails (Stryker's
 * `thresholds.break`). A floor sits just under the last measured score and
 * only ever goes up.
 */
// ingestion-service's reads and skips, shared by its four matrix entries.
const INGESTION_READS = [
  '/packages/core/src',
  '/packages/nest-common/src',
  '/packages/grpc-proto/src',
  // office-zip.spec reads a real Word file the demo seeder uploads.
  '/scripts/seed-demo/fixtures/new-starter-guide.docx',
];

// Each works only against Postgres, Qdrant, NATS, Redis, BullMQ or a
// booted app; the e2e spec named beside it fails when the file is flipped
// by hand.
const INGESTION_SKIP = [
  // The Prisma client, generated from the schema: not code this repo writes.
  'generated/**',
  // The process entrypoint only: booted by test/system's spawn of
  // `start:prod` and CI's images and stack jobs.
  'main.ts',
  // One call into nest-common each, run by `db:apply`.
  'database-check.ts',
  'schema-apply.ts',
  // Operator scripts with no harness: only `npm run ai:reembed` and
  // `npm run projection:backfill` run them (a known gap).
  'ai-reembed.ts',
  'projection-backfill.ts',
  // Boot wiring, the shutdown order and the probes: test/lifecycle.e2e-spec.
  'create-app.ts',
  'modules/ops/ops.module.ts',
  // limit-alert-redis.e2e-spec.
  'modules/limit-alerts/limit-alerts.module.ts',
  'modules/ai-ledger/quota-alert.service.ts',
  // documents.e2e-spec.
  'modules/documents/documents.service.ts',
  // ingestion-pipeline.e2e-spec.
  'modules/ingestion/ingestion.processor.ts',
  'modules/ingestion/conflict-check-queue.service.ts',
  // conflict-check.e2e-spec.
  'modules/ingestion/conflict-check.service.ts',
  // scheduled-jobs.e2e-spec, scheduler.e2e-spec.
  'modules/scheduled/document-flag-writer.ts',
  'modules/ingestion/ingestion-reconcile.sweep.ts',
  'modules/ingestion/scope-reconcile.sweep.ts',
  'modules/ingestion/scope-writer.service.ts',
  'modules/ingestion/ingestion-queue.service.ts',
  'modules/ingestion/scope-fanout-queue.service.ts',
  'modules/scheduled/quota-reconciliation.job.ts',
  'modules/scheduled/discarded-draft.sweep.ts',
  'modules/scheduler/scheduler.processor.ts',
  // ai-ledger.e2e-spec.
  'modules/ai-ledger/ai-ledger.service.ts',
  'modules/ai-ledger/quota-counter.service.ts',
  // projection-cursor-seed.e2e-spec.
  'modules/scheduled/chunk-usage.projection.ts',
  'modules/prisma/database.seeder.ts',
  // ingestion-jobs.e2e-spec.
  'modules/ingestion-jobs/ingestion-jobs.service.ts',
  // document-flags.e2e-spec.
  'modules/document-flags/document-flags.service.ts',
  // knowledge-articles.e2e-spec.
  'modules/knowledge-articles/knowledge-articles.service.ts',
  // conflict-check.e2e-spec, ai-rollup.e2e-spec.
  'modules/scheduler/ledger-daily.sequence.ts',
  // ai-rollup.e2e-spec.
  'modules/analytics/ai-generation-rollup.job.ts',
  // platform-usage.e2e-spec.
  'modules/platform/platform.service.ts',
  // ai-analytics-bounds.e2e-spec (both range bounds and each list).
  'modules/analytics/ai-analytics.service.ts',
  // The tenant rules and the alarm generation: scoped-client.e2e-spec,
  // one row per rule.
  'modules/prisma/prisma.service.ts',
  'modules/limit-alerts/generation.store.ts',
  // Generated from the schema by db:generate.
  'modules/prisma/relations.generated.ts',
  // Nest module wiring.
  '**/*.module.ts',
];

const PACKAGES = {
  contracts: { reads: [], floor: 85 },
  // Its password-rules spec reads the gateway's published schema.
  'client-logic': {
    reads: ['/docs/reference/openapi.json'],
    skip: [
      // A table of footer copy with no logic: every mutant is a copy change.
      // Each sentence is asserted where it is rendered, in the web's
      // ticket-view spec.
      'answer-footer.ts',
    ],
    floor: 80,
  },
  core: { reads: [], floor: 90 },
  // Its source imports `@synapsedesk/core`, which its suite maps to source.
  'nest-common': {
    reads: ['/packages/core/src'],
    // Each works only against live infrastructure, so a unit row would mock
    // the thing it tests; the e2e beside it is what exercises it.
    skip: [
      // A pull-consumer loop on live JetStream: ticket's audit-consumer and
      // notification's jetstream-bootstrap e2e.
      'jetstream/jetstream-consumer.ts',
      // Creates and updates streams on live NATS: the same two e2e.
      'jetstream/jetstream-bootstrap.ts',
      // Nest module wiring over a NATS connection: every service's boot.
      'jetstream/jetstream.module.ts',
      // Discovery and BullMQ close on destroy: ticket's lifecycle e2e, a real
      // shutdown.
      'shutdown/shutdown.module.ts',
      // Boots an app context and runs the schema step: `db:apply` in every
      // e2e setup.
      'utils/schema-apply.ts',
      // BullMQ repeatable jobs on Redis: the auth, ingestion and ticket
      // scheduler e2e.
      'scheduler/scheduler.registrar.ts',
      // A Redis generation store and a JetStream publish around contracts'
      // unit-tested evaluateLimitAlert: ingestion's limit-alert-redis e2e
      // fails when its alert condition is flipped (checked by hand).
      'utils/limit-alert-publisher.ts',
    ],
    // 83.5% at its first full run; what survives is mostly the database and
    // gRPC health probes, which only a service e2e exercises.
    floor: 80,
  },
  // Its source imports nest-common, which imports core; its suite maps both
  // to source.
  'grpc-proto': {
    reads: ['/packages/nest-common/src', '/packages/core/src'],
    skip: [
      // Generated from the .proto files by ts-proto: not code this repo writes.
      'generated/**',
      // Fixtures and probes other suites run (pageRequest, the tenant probe):
      // test tooling, which those suites exercise, not shipped behavior.
      'testing/**',
    ],
    // 96.7% at its final run; what survives is log text and equivalents.
    floor: 95,
  },
  // A service: its own directory, and the shared packages its suite maps to
  // source.
  'storage-service': {
    dir: 'services/storage-service',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
    ],
    // Each works only against the bucket, Redis, NATS or a booted app; the
    // suite named beside it fails when the file is flipped by hand.
    skip: [
      // The process entrypoint only: booted by test/system's spawn of
      // `start:prod` and CI's images and stack jobs.
      'main.ts',
      // Boot wiring and the shutdown order: test/lifecycle.e2e-spec.
      'create-app.ts',
      // The readiness probes' wiring: test/lifecycle.e2e-spec.
      'modules/ops/ops.module.ts',
      // Bucket orchestration over the emulator, its path and size rules
      // private to it: storage.e2e-spec.
      'modules/storage/storage.service.ts',
      // The per-purpose policy table it reads: storage.e2e-spec.
      'common/purpose-registry.ts',
      // The pending-upload record in Redis: storage.e2e-spec.
      'modules/storage/pending-upload.store.ts',
      // A NATS consumer deleting from the bucket: delete-consumer.e2e-spec.
      'modules/delete-consumer/delete.consumer.ts',
      // Nest module wiring.
      '**/*.module.ts',
    ],
    // 85.6% at its final run; what survives is the fetcher's real-socket
    // hop and Firebase's SDK start-up, which the storage e2e drives.
    floor: 85,
  },
  'notification-service': {
    dir: 'services/notification-service',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
    ],
    // Each works only against Postgres, NATS, Redis, BullMQ, FCM or a booted
    // app; the e2e spec named beside it fails when the file is flipped by hand.
    skip: [
      // The Prisma client, generated from the schema: not code this repo writes.
      'generated/**',
      // The process entrypoint only: booted by test/system's spawn of
      // `start:prod` and CI's images and stack jobs.
      'main.ts',
      // One call into nest-common each, run by `db:apply`:
      // database-check.e2e-spec, and CI's db:apply step.
      'database-check.ts',
      'schema-apply.ts',
      // Boot wiring, the shutdown order and the probes: test/lifecycle.e2e-spec.
      'create-app.ts',
      'modules/ops/ops.module.ts',
      // preferences.e2e-spec.
      'modules/deliveries/delivery-recorder.service.ts',
      'modules/preferences/preference-resolver.service.ts',
      'modules/preferences/preferences.service.ts',
      // feed.e2e-spec, inbound-thread.e2e-spec.
      'modules/feed/feed.service.ts',
      'modules/feed/inbound-thread.service.ts',
      // push.e2e-spec.
      'modules/feed/notifications-grpc.controller.ts',
      'modules/push/device-token.service.ts',
      'modules/push/firebase-messaging.service.ts',
      // in-app-notifications.e2e-spec.
      'modules/in-app/in-app-notification.service.ts',
      'modules/notifications.controller.ts',
      'modules/prisma/database.seeder.ts',
      // ticket-notifications.e2e-spec.
      'modules/in-app/ticket-notification.consumer.ts',
      'modules/realtime/notification-realtime.publisher.ts',
      // inbound-rejection.e2e-spec.
      'modules/inbound-email/inbound-rejection.consumer.ts',
      // The tenant rules: scoped-client.e2e-spec.
      'modules/prisma/prisma.service.ts',
      // webhooks.e2e-spec.
      'modules/webhooks/webhook-admin.service.ts',
      'modules/webhooks/webhook-delivery.processor.ts',
      'modules/webhooks/webhook-dispatch.service.ts',
      'modules/webhooks/webhook-sender.service.ts',
      // Generated from the schema by db:generate.
      'modules/prisma/relations.generated.ts',
      // Nest module wiring.
      '**/*.module.ts',
    ],
    // 89.5% at its final run; what survives is email copy, log text and
    // equivalents in the cursor and quiet-hours guards.
    floor: 85,
  },
  'auth-service': {
    dir: 'services/auth-service',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
    ],
    // Each works only against Postgres, Redis, NATS, BullMQ or a booted app;
    // the e2e spec named beside it fails when the file is flipped by hand.
    skip: [
      // The Prisma client, generated from the schema: not code this repo writes.
      'generated/**',
      // The process entrypoint only: booted by test/system's spawn of
      // `start:prod` and CI's images and stack jobs.
      'main.ts',
      // One call into nest-common each, run by `db:apply`.
      'database-check.ts',
      'schema-apply.ts',
      // An operator script with no harness: only `npm run allowlists:clean`
      // runs it; the e2e calls the service it wires directly.
      'allowlist-cleanup.ts',
      // Boot wiring, the shutdown order and the probes: test/lifecycle.e2e-spec.
      'create-app.ts',
      'modules/ops/ops.module.ts',
      'modules/finance/finance.module.ts',
      'modules/limit-alerts/limit-alerts.module.ts',
      // auth.e2e-spec, sessions.e2e-spec.
      'modules/auth/auth.service.ts',
      'modules/sessions/sessions.service.ts',
      'modules/sessions/revoked-sessions.ts',
      // two-factor.e2e-spec.
      'modules/auth/two-factor-auth.service.ts',
      // users.e2e-spec, temporary-lock.e2e-spec.
      'modules/users/users.service.ts',
      'modules/users/expired-lock.sweep.ts',
      // organizations.e2e-spec, inbound-token.e2e-spec, allowlist-cleanup.e2e-spec.
      'modules/organizations/organizations.service.ts',
      'modules/organizations/allowlist-cleanup.service.ts',
      // roles.e2e-spec, departments.e2e-spec.
      'modules/roles/roles.service.ts',
      'modules/departments/departments.service.ts',
      // platform.e2e-spec.
      'modules/platform/platform.service.ts',
      // invitations.e2e-spec, otp.e2e-spec.
      'modules/invitations/invitations.service.ts',
      'modules/otp/otp.service.ts',
      // billing, plan-admin and plan-change e2e specs.
      'modules/billing/plan-admin.service.ts',
      'modules/billing/plan-change.service.ts',
      'modules/billing/entitlement-writer.service.ts',
      'modules/billing/billing.service.ts',
      'modules/billing/dunning.service.ts',
      'modules/billing/billing-event.publisher.ts',
      'modules/billing/plan-catalog.service.ts',
      'modules/billing/plan-assignment.ts',
      // finance.e2e-spec.
      'modules/finance/finance.service.ts',
      'modules/finance/billing-snapshot.store.ts',
      'modules/finance/billing-snapshot.job.ts',
      // scheduler.e2e-spec, otp.e2e-spec.
      'modules/sessions/expired-records.job.ts',
      'modules/scheduler/scheduler.processor.ts',
      // limit-alert-redis.e2e-spec.
      'modules/limit-alerts/generation.store.ts',
      // bootstrap, free-tier, plan-admin and schema-objects e2e specs.
      'modules/prisma/database.seeder.ts',
      // The tenant rules: scoped-client.e2e-spec, one row per rule.
      'modules/prisma/prisma.service.ts',
      // Generated from the schema by db:generate.
      'modules/prisma/relations.generated.ts',
      // Nest module wiring.
      '**/*.module.ts',
    ],
    // 91.1% at its final run (concurrency 1); what survives is the public
    // email-domain list and Prisma include literals only a query reads.
    floor: 88,
  },
  'ticket-service': {
    dir: 'services/ticket-service',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
    ],
    // Each works only against Postgres, NATS, Redis, BullMQ or a booted app;
    // the e2e spec named beside it fails when the file is flipped by hand.
    skip: [
      // The Prisma client, generated from the schema: not code this repo writes.
      'generated/**',
      // The process entrypoint only: booted by test/system's spawn of
      // `start:prod` and CI's images and stack jobs.
      'main.ts',
      // One call into nest-common each, run by `db:apply`.
      'database-check.ts',
      'schema-apply.ts',
      // Boot wiring, the shutdown order and the probes: test/lifecycle.e2e-spec.
      'create-app.ts',
      'modules/ops/ops.module.ts',
      // messages.e2e-spec.
      'modules/messages/messages.service.ts',
      'modules/ticket-access/ticket-access.service.ts',
      'modules/ai-client/ledger-client.service.ts',
      // tickets.e2e-spec.
      'modules/tickets/tickets.service.ts',
      // tickets, messages and assignments e2e specs.
      'modules/events/ticket-event.publisher.ts',
      // export.e2e-spec, tenant-probe.e2e-spec.
      'modules/analytics/export.processor.ts',
      'modules/analytics/export.service.ts',
      // tenant-probe.e2e-spec, scheduler.e2e-spec, ticket-rollup.e2e-spec.
      'modules/analytics/analytics.service.ts',
      'modules/analytics/ticket-rollup.job.ts',
      'modules/scheduler/scheduler.processor.ts',
      // feedback.e2e-spec.
      'modules/feedback/feedback.service.ts',
      // ai.e2e-spec.
      'modules/ai/ai.service.ts',
      // ai-attachments, opening-attachments, attachment-binding e2e specs.
      'modules/ai-attachments/ai-attachment.service.ts',
      'modules/attachment-binder/attachment-binder.ts',
      'modules/scheduler/outage-retries.ts',
      // assignments.e2e-spec.
      'modules/assignments/assignments.service.ts',
      // audit-consumer.e2e-spec, audit-read.e2e-spec.
      'modules/audit/audit.consumer.ts',
      'modules/audit/audit-read.service.ts',
      // The tenant rules: scoped-client.e2e-spec, one row per rule.
      'modules/prisma/prisma.service.ts',
      // schema-objects.e2e-spec.
      'modules/prisma/database.seeder.ts',
      // Generated from the schema by db:generate.
      'modules/prisma/relations.generated.ts',
      // Nest module wiring.
      '**/*.module.ts',
    ],
    // 98.1% at its final run; what survives is log text and equivalents in
    // the refusal readers and the citation guard.
    floor: 95,
  },
  'ingestion-service': {
    dir: 'services/ingestion-service',
    reads: INGESTION_READS,
    skip: [
      ...INGESTION_SKIP,
      // Its own matrix entries, by directory and then by file: one job could
      // not hold the parsers' specs.
      'modules/ingestion/**',
    ],
    // 88.8% at its final run (concurrency 1).
    floor: 85,
  },
  // The document pipeline's directory, split out of `ingestion-service`: its
  // specs open real PDF, Office and OCR fixtures, and alone take most of the
  // service's run.
  'ingestion-service-ingestion': {
    only: ['modules/ingestion/**'],
    dir: 'services/ingestion-service',
    reads: INGESTION_READS,
    skip: [
      ...INGESTION_SKIP,
      // Their own matrix entries: the specs that reach them run real PDF and
      // OCR fixtures, and each alone fills a job's budget.
      'modules/ingestion/document-parser.service.ts',
      'modules/ingestion/ocr.service.ts',
    ],
    // 92.9% at its final run (concurrency 1).
    floor: 90,
  },
  // The parser alone: its specs parse real PDF, Office and spreadsheet files.
  'ingestion-service-parser': {
    only: ['modules/ingestion/document-parser.service.ts'],
    dir: 'services/ingestion-service',
    reads: INGESTION_READS,
    skip: INGESTION_SKIP,
    // 71.6% at its final run (concurrency 1).
    floor: 68,
  },
  // OCR alone: its specs run the real pdftoppm and tesseract.
  'ingestion-service-ocr': {
    only: ['modules/ingestion/ocr.service.ts'],
    dir: 'services/ingestion-service',
    reads: INGESTION_READS,
    skip: INGESTION_SKIP,
    // 85.2% at its final run (concurrency 1).
    floor: 82,
  },
};

const name = process.env.MUTATION_PACKAGE;
if (!(name in PACKAGES)) {
  throw new Error(
    `MUTATION_PACKAGE must be one of ${Object.keys(PACKAGES).join(', ')}, not "${name}"`,
  );
}
const reports = `reports/mutation/${name}`;
/** Where the target lives: a package by default, or a service's `dir`. */
const dir = PACKAGES[name].dir ?? `packages/${name}`;
const keep = [
  '/package.json',
  '/tsconfig.json',
  '/jest.config.base.ts',
  '/jest.vm-modules.ts',
  '/packages/testing/src',
  `/${dir}`,
  // Every package's own suite maps `@synapsedesk/contracts` to its source.
  '/packages/contracts/src',
  ...PACKAGES[name].reads,
];

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'jest',
  jest: {
    projectType: 'custom',
    configFile: `${dir}/jest.config.ts`,
  },
  // `jest.vm-modules.ts` refuses to start Jest without it.
  testRunnerNodeArgs: ['--experimental-vm-modules'],
  coverageAnalysis: 'perTest',
  // A fresh worker every 50 mutants. With perTest coverage the Jest runner
  // keeps each test file's realm alive after it finishes (stryker-js#6253), so
  // one worker grew past 4 GB over a run; restarting it bounds that growth
  // (at 100, two workers still reached 2 GB each).
  maxTestRunnerReuse: 50,
  concurrency: 2,
  mutate: [
    // `only` narrows an entry to part of its source, for a target split into
    // CI matrix entries; each part keeps its own report and floor.
    ...(PACKAGES[name].only ?? ['**/*.ts']).map((glob) => `${dir}/src/${glob}`),
    `!${dir}/src/**/*.spec.ts`,
    `!${dir}/src/**/index.ts`,
    ...(PACKAGES[name].skip ?? []).map((file) => `!${dir}/src/${file}`),
  ],
  // Everything is ignored, then the paths in `keep` are let back in (Stryker
  // re-includes their parent directories by itself).
  ignorePatterns: [
    '/*',
    '/packages/*',
    '/packages/testing/*',
    '/services/*',
    '/docs/*',
    '/docs/reference/*',
    ...keep.map((path) => `!${path}`),
    'dist',
  ],
  tempDirName: join(homedir(), '.cache', 'synapsedesk-stryker'),
  incremental: true,
  incrementalFile: `${reports}/incremental.json`,
  thresholds: { break: PACKAGES[name].floor },
  reporters: ['html', 'json', 'clear-text', 'progress'],
  htmlReporter: { fileName: `${reports}/index.html` },
  jsonReporter: { fileName: `${reports}/mutation.json` },
};
