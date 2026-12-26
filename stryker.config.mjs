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
  web: {
    dir: 'apps/web',
    reads: ['/packages/client-logic/src'],
    // `src/lib`, and the hooks that touch no DOM. Left out, by what they
    // touch: use-mobile and use-reduced-motion (matchMedia), use-leave-guard
    // (document clicks, beforeunload), use-live-ticket (document visibility),
    // use-attachments (sessionStorage), use-open-portal (location) and
    // use-google-sign-in (navigator). Components are the screen and Playwright
    // suites'.
    only: [
      'lib/**/*.ts',
      'hooks/use-viewer.ts',
      'components/settings/use-organization-cache.ts',
      'components/ticket/use-directory.ts',
      'components/documents/use-document-live.ts',
      'components/account/use-code-challenge.ts',
    ],
    // Only the pure modules' own specs. `src/lib` is imported throughout the
    // components, and a component spec that renders through it doesn't hold
    // its logic: counted, it would run dozens of jsdom specs per mutant (a
    // worker reached 4.6 GB, and a run ~15 hours).
    skip: [
      // Each does nothing a unit row could hold without mocking what it does:
      // confetti on a canvas in the theme's colors (celebrate), leaving for
      // another origin (leave), two cookie names (session-cookies) and a
      // context's default (support).
      'lib/celebrate.ts',
      'lib/leave.ts',
      'lib/session-cookies.ts',
      'lib/support.ts',
      // Firebase's popup sign-in: google.e2e-spec.ts's, through the emulator.
      'lib/google-sign-in.ts',
    ],
    testRegex: String.raw`src/(lib/.*|hooks/use-viewer|components/(settings/use-organization-cache|ticket/use-directory|documents/use-document-live|account/use-code-challenge))\.spec\.tsx?$`,
    floor: 80,
  },
  mobile: {
    dir: 'apps/mobile',
    reads: ['/packages/api-client/src', '/packages/client-logic/src'],
    // `src/lib`, and the hooks that are logic only. Left out, by what they
    // touch: use-live-ticket (AppState, expo-crypto), use-google-sign-in and
    // lib/google-sign-in (native Google sign-in), and lib/use-push
    // (expo-notifications' listeners and permission prompt). Components are
    // the screen specs' and the Maestro flows', but dictation's, which hold
    // each of its states on their own.
    only: [
      'lib/**/*.{ts,tsx}',
      'components/account/use-code-challenge.ts',
      'components/dictation.tsx',
    ],
    // Only the pure modules' own specs, as the web's entry: a component spec
    // that renders through `src/lib` doesn't hold its logic.
    skip: [
      'lib/use-push.ts',
      // Firebase and Google sign-in through their native SDKs: what survives
      // is the options handed to them, which only the device checks.
      'lib/google-sign-in.ts',
      // Each holds no logic a unit row could check: the app config's origins
      // read once at import (gateway), a file read and write through
      // expo-file-system (stored), one list query's constant (tickets) and
      // the class-name merge (utils).
      'lib/gateway.ts',
      'lib/stored.ts',
      'lib/tickets.ts',
      'lib/utils.ts',
    ],
    // A fresh worker every 20 mutants: at 50, two workers outgrew the machine's
    // headroom (one reached 3 GB); at 20 a worker peaked at 2.4 GB.
    reuse: 20,
    // 93.3% at its final run; what survives is equivalents (dependency
    // arrays, guards that back each other up), copy and storage keys.
    floor: 90,
    // Its config names `testMatch`, which Jest refuses beside a `testRegex`.
    testMatch: [
      '<rootDir>/src/lib/**/*.spec.{ts,tsx}',
      '<rootDir>/src/components/account/use-code-challenge.spec.{ts,tsx}',
      '<rootDir>/src/components/dictation.spec.tsx',
    ],
  },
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
  // The gateway minus inbound-email and most of common/, which have their own
  // matrix entries: its static mutants each run the whole unit suite.
  'api-gateway': {
    only: [
      'modules/**/*.ts',
      'strategies/**/*.ts',
      'app.module.ts',
      'main.ts',
      'common/decorators/**/*.ts',
      'common/config/**/*.ts',
    ],
    dir: 'services/api-gateway',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
      // The published schemas some rows hold the routes against.
      '/docs/reference/schema.gql',
      '/docs/reference/openapi.json',
      // The parity and route fixtures the inbound-email and org-access rows read.
      '/test/fixtures/inbound-email',
      '/test/fixtures/lifecycle/org-access-routes.json',
      // The producers some rows pair with: plan-usage.composer.spec and
      // entity-writers.spec read auth-service's source.
      '/services/auth-service/src/modules/billing/plan-admin.service.ts',
      '/services/auth-service/src/modules/users/users.service.ts',
      '/services/auth-service/src/modules/departments/departments.service.ts',
      // env.validation.spec holds the sending address to notification-service's.
      '/services/notification-service/.env.test',
    ],
    skip: [
      // Its spec reads this source as TEXT to hold the pattern literal to its
      // docblock, which Stryker's instrumented copy no longer is.
      'common/decorators/no-emoji.decorator.ts',
      // Its own matrix entry, `api-gateway-inbound-email`: its parity and fuzz
      // fixtures run some two hundred tests per mutant.
      'modules/inbound-email/**',
      // The process entrypoint only: booted by test/system and CI's images job.
      'main.ts',
      // Nest module wiring.
      '**/*.module.ts',
      // Each works only through a booted gateway; the spec named above each
      // group fails when the file is flipped by hand.
      // test/gateway-contract/specs/auth.contract-spec.
      'modules/auth/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/client-errors.contract-spec.
      'modules/client-errors/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/documents.contract-spec.
      'modules/documents/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/email-verified-order.contract-spec.
      'common/guards/email-verified.guard.ts',
      // test/gateway-contract/specs/explicit-null.contract-spec.
      'common/decorators/optional.decorator.ts',
      // test/gateway-contract/specs/graphql-documents.contract-spec.
      'common/graphql/loaders/document.loader.ts',
      // test/gateway-contract/specs/http-metrics.contract-spec.
      'modules/metrics/http-metrics.middleware.ts',
      // test/gateway-contract/specs/job-gauge.contract-spec.
      'modules/metrics/job-metrics.collector.ts',
      // test/gateway-contract/specs/ledger-outbox-gauge.contract-spec.
      'modules/metrics/ledger-outbox.client.ts',
      // test/gateway-contract/specs/org-lifecycle.contract-spec.
      'common/interceptors/organization-status.interceptor.ts',
      // test/gateway-contract/specs/origin-check.contract-spec.
      'common/middleware/origin.middleware.ts',
      // test/gateway-contract/specs/otp.contract-spec.
      'modules/otp/**/*.{controller,resolver,client,mapper}.ts',
      'modules/otp/otp.service.ts',
      // test/gateway-contract/specs/permission-coverage.contract-spec.
      'modules/departments/**/*.{controller,resolver,client,mapper}.ts',
      'modules/invitations/**/*.{controller,resolver,client,mapper}.ts',
      'modules/organizations/**/*.{controller,resolver,client,mapper}.ts',
      'modules/roles/**/*.{controller,resolver,client,mapper}.ts',
      'modules/sessions/**/*.{controller,resolver,client,mapper}.ts',
      'modules/tickets/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/platform-guard-order.contract-spec.
      'common/guards/super-admin.guard.ts',
      // test/gateway-contract/specs/platform.contract-spec.
      'modules/platform/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/realtime.contract-spec.
      'modules/realtime/agents.ts',
      'modules/realtime/realtime.gateway.ts',
      // test/gateway-contract/specs/sessions.contract-spec.
      'modules/sessions/sessions.service.ts',
      // test/gateway-contract/specs/socket-refusals.contract-spec.
      'common/decorators/secure-gateway.decorator.ts',
      'modules/realtime/dto/**',
      // test/gateway-contract/specs/transcriptions.contract-spec.
      'modules/transcriptions/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/user-admin.contract-spec.
      'modules/users/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/webhook-throttle.contract-spec.
      'common/decorators/skip-every-tier.decorator.ts',
      // test/modules/ai.e2e-spec.
      'modules/tickets/ai.service.ts',
      // test/modules/analytics.e2e-spec.
      'modules/analytics/**/*.{controller,resolver,client,mapper}.ts',
      'modules/analytics/analytics.service.ts',
      'modules/analytics/dto/**',
      // test/modules/assignments,tickets.e2e-spec.
      'modules/tickets/assignments.service.ts',
      // test/modules/audit-logs.e2e-spec.
      'modules/audit-logs/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/auth,remembered-devices.e2e-spec.
      'common/guards/jwt-2fa.guard.ts',
      // test/modules/auth,sweeps/permission-guard.e2e-spec.
      'common/guards/jwt-auth.guard.ts',
      // test/modules/auth.e2e-spec.
      'common/guards/guest.guard.ts',
      'common/guards/two-factor-enrollment.guard.ts',
      'strategies/jwt-2fa.strategy.ts',
      'strategies/jwt.strategy.ts',
      // test/modules/billing.e2e-spec.
      'common/decorators/org-access.decorator.ts',
      'modules/billing/**/*.{controller,resolver,client,mapper}.ts',
      'modules/billing/plan-change.guard.ts',
      'modules/billing/webhooks.controller.ts',
      // test/modules/cache,entity-cache.e2e-spec.
      'common/decorators/cacheable.decorator.ts',
      // test/modules/cache.e2e-spec.
      'common/decorators/require-permission-for-query.decorator.ts',
      'common/guards/query-permission.guard.ts',
      // test/modules/chat.e2e-spec.
      'modules/chat/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/client-errors.e2e-spec.
      'common/guards/optional-jwt-auth.guard.ts',
      // test/modules/cors.e2e-spec.
      'common/middleware/json-body.middleware.ts',
      // test/modules/documents.e2e-spec.
      'modules/documents/dto/**',
      // test/modules/entity-cache.e2e-spec.
      'common/decorators/invalidate-cache.decorator.ts',
      // test/modules/feedback.e2e-spec.
      'modules/feedback/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/graphql.e2e-spec.
      'common/graphql/depth-limit.rule.ts',
      'common/graphql/enums.ts',
      'modules/tickets/dto/**',
      // test/modules/health,graphql.e2e-spec.
      'modules/health/version.resolver.ts',
      // test/modules/health.e2e-spec.
      'modules/health/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/ingestion-jobs.e2e-spec.
      'modules/ingestion-jobs/**/*.{controller,resolver,client,mapper}.ts',
      'modules/ingestion-jobs/ingestion-jobs.service.ts',
      // test/modules/knowledge.e2e-spec.
      'modules/knowledge/**/*.{controller,resolver,client,mapper}.ts',
      'modules/knowledge/knowledge-articles.service.ts',
      'modules/knowledge/knowledge.service.ts',
      // test/modules/metrics.e2e-spec.
      'modules/metrics/metrics.registry.ts',
      // test/modules/notifications.e2e-spec.
      'modules/notifications/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/platform-jobs.e2e-spec.
      'common/decorators/response-message.decorator.ts',
      'modules/platform-jobs/**/*.{controller,resolver,client,mapper}.ts',
      'modules/platform-jobs/platform-jobs.client.ts',
      'modules/platform-jobs/platform-jobs.service.ts',
      // test/modules/platform-organizations,platform-plans,platform-finance.e2e-spec.
      'modules/platform/platform.mapper.ts',
      // test/modules/realtime,realtime-replicas.e2e-spec.
      'modules/realtime/ai-stream.service.ts',
      'modules/realtime/socket-store.ts',
      // test/modules/realtime.e2e-spec.
      'common/guards/smart-throttler.guard.ts',
      'modules/realtime/ticket-access.service.ts',
      // test/modules/throttler,auth.e2e-spec.
      'common/decorators/auth-throttle.decorator.ts',
      // test/modules/webhook-endpoints.e2e-spec.
      'modules/webhook-endpoints/**/*.{controller,resolver,client,mapper}.ts',
      // test/sweeps/cookie.e2e-spec.
      'modules/auth/jwt-cookie.service.ts',
      // test/sweeps/cors-contract,cors.e2e-spec.
      'common/config/cors.config.ts',
      // test/sweeps/openapi,sweeps/cors-contract,sweeps/security-headers,throttler,graphql.e2e-spec.
      'common/config/swagger.config.ts',
      // test/sweeps/openapi,sweeps/dto-contract,sweeps/permission-guard.e2e-spec.
      'common/decorators/api-response.decorator.ts',
      // test/sweeps/openapi.e2e-spec.
      'common/config/markdown-contract.config.ts',
      // test/sweeps/permission-guard.e2e-spec.
      'common/decorators/require-permission.decorator.ts',
      'common/guards/permission.guard.ts',
      // test/sweeps/response-envelope.e2e-spec.
      'common/interceptors/transform.interceptor.ts',
      // DTO bounds: test/sweeps/openapi.e2e-spec, which pins the published
      // document (each Published* decorator publishes what it validates).
      'modules/auth/dto/**',
      'modules/billing/dto/**',
      'modules/chat/dto/**',
      'modules/client-errors/dto/**',
      'modules/departments/dto/**',
      'modules/feedback/dto/**',
      'modules/invitations/dto/**',
      'modules/knowledge/dto/**',
      'modules/notifications/dto/**',
      'modules/organizations/dto/**',
      'modules/platform-jobs/dto/**',
      'modules/platform/dto/**',
      'modules/roles/dto/**',
      'modules/users/dto/**',
      'modules/webhook-endpoints/dto/**',
      // The module services: the spec named fails when each is flipped by hand.
      // test/gateway-contract/specs/auth.contract-spec.
      'modules/auth/auth.service.ts',
      // test/gateway-contract/specs/departments.contract-spec.
      'modules/departments/departments.service.ts',
      // test/gateway-contract/specs/invitations.contract-spec.
      'modules/invitations/invitations.service.ts',
      // test/gateway-contract/specs/organizations.contract-spec.
      'modules/organizations/organizations.service.ts',
      // test/gateway-contract/specs/realtime-handshake-limits.contract-spec.
      'modules/realtime/ws-throttler.service.ts',
      // test/gateway-contract/specs/redis-outage.contract-spec.
      'modules/health/redis-health.service.ts',
      // test/gateway-contract/specs/revoked-sessions.contract-spec.
      'modules/realtime/revoked-socket.sweep.ts',
      // test/gateway-contract/specs/two-factor-auth.contract-spec.
      'modules/auth/two-factor-auth.service.ts',
      // test/gateway-contract/specs/user-admin.contract-spec.
      'modules/users/users.service.ts',
      // test/modules/audit-logs.e2e-spec.
      'modules/audit-logs/audit-logs.service.ts',
      // test/modules/billing.e2e-spec.
      'modules/billing/billing.service.ts',
      // test/modules/cache.e2e-spec.
      'modules/analytics/analytics-cache.service.ts',
      // test/modules/chat.e2e-spec.
      'modules/tickets/messages.service.ts',
      // test/modules/feedback.e2e-spec.
      'modules/feedback/feedback.service.ts',
      // test/modules/health.e2e-spec.
      'modules/health/drain-state.service.ts',
      'modules/health/ops-routes.ts',
      // test/modules/metrics.e2e-spec.
      'modules/metrics/metrics.server.ts',
      // test/modules/notifications.e2e-spec.
      'modules/notifications/notifications.service.ts',
      // test/modules/platform-plans.e2e-spec.
      'modules/platform/plan-usage.composer.ts',
      // test/modules/realtime.e2e-spec.
      'modules/realtime/document-events.consumer.ts',
      'modules/realtime/notification-events.consumer.ts',
      'modules/realtime/organization-status.consumer.ts',
      'modules/realtime/presence.service.ts',
      'modules/realtime/ticket-events.consumer.ts',
      'modules/realtime/ticket-viewers.service.ts',
      // test/modules/tickets.e2e-spec.
      'modules/tickets/tickets.service.ts',
      // test/modules/webhook-endpoints.e2e-spec.
      'modules/webhook-endpoints/webhook-endpoints.service.ts',
      // Each held by a row the hand flips asked for.
      // test/modules/documents.e2e-spec.
      'modules/documents/documents.service.ts',
      // test/modules/platform-organizations.e2e-spec.
      'modules/platform/platform.service.ts',
      // test/modules/roles-users.e2e-spec.
      'modules/roles/roles.service.ts',
      // test/modules/tickets.e2e-spec.
      'modules/tickets/ticket-references.service.ts',
      // test/modules/health.e2e-spec.
      'modules/health/service-registry.service.ts',
      // test/modules/lifecycle.e2e-spec.
      'modules/realtime/gateway-servers.ts',
      // The decorators part's files only a booted gateway holds.
      // test/sweeps/security-headers.e2e-spec.
      'common/config/security-headers.config.ts',
      // test/sweeps/openapi.e2e-spec and test/modules/tickets.e2e-spec (the
      // date-time refusal's text).
      'common/decorators/published-validators.decorator.ts',
    ],
    // 86.74% at its final run (concurrency 1).
    floor: 83,
  },
  // The gateway's common/ minus decorators, config, graphql and cache.
  'api-gateway-common': {
    only: ['common/**/*.ts'],
    dir: 'services/api-gateway',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
      // The published schemas some rows hold the routes against.
      '/docs/reference/schema.gql',
      '/docs/reference/openapi.json',
      // The parity and route fixtures the inbound-email and org-access rows read.
      '/test/fixtures/inbound-email',
      '/test/fixtures/lifecycle/org-access-routes.json',
      // The producers some rows pair with: plan-usage.composer.spec and
      // entity-writers.spec read auth-service's source.
      '/services/auth-service/src/modules/billing/plan-admin.service.ts',
      '/services/auth-service/src/modules/users/users.service.ts',
      '/services/auth-service/src/modules/departments/departments.service.ts',
      // env.validation.spec holds the sending address to notification-service's.
      '/services/notification-service/.env.test',
    ],
    skip: [
      'common/decorators/**',
      'common/config/**',
      // Their own matrix entry, `api-gateway-graphql`: half of common's run
      // time, and most of its static mutants.
      'common/graphql/**',
      'common/cache/**',
      // Its spec reads this source as TEXT to hold the pattern literal to its
      // docblock, which Stryker's instrumented copy no longer is.
      'common/decorators/no-emoji.decorator.ts',
      // Its own matrix entry, `api-gateway-inbound-email`: its parity and fuzz
      // fixtures run some two hundred tests per mutant.
      'modules/inbound-email/**',
      // The process entrypoint only: booted by test/system and CI's images job.
      'main.ts',
      // Nest module wiring.
      '**/*.module.ts',
      // Each works only through a booted gateway; the spec named above each
      // group fails when the file is flipped by hand.
      // test/gateway-contract/specs/auth.contract-spec.
      'modules/auth/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/client-errors.contract-spec.
      'modules/client-errors/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/documents.contract-spec.
      'modules/documents/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/email-verified-order.contract-spec.
      'common/guards/email-verified.guard.ts',
      // test/gateway-contract/specs/explicit-null.contract-spec.
      'common/decorators/optional.decorator.ts',
      // test/gateway-contract/specs/graphql-documents.contract-spec.
      'common/graphql/loaders/document.loader.ts',
      // test/gateway-contract/specs/http-metrics.contract-spec.
      'modules/metrics/http-metrics.middleware.ts',
      // test/gateway-contract/specs/job-gauge.contract-spec.
      'modules/metrics/job-metrics.collector.ts',
      // test/gateway-contract/specs/org-lifecycle.contract-spec.
      'common/interceptors/organization-status.interceptor.ts',
      // test/gateway-contract/specs/origin-check.contract-spec.
      'common/middleware/origin.middleware.ts',
      // test/gateway-contract/specs/otp.contract-spec.
      'modules/otp/**/*.{controller,resolver,client,mapper}.ts',
      'modules/otp/otp.service.ts',
      // test/gateway-contract/specs/permission-coverage.contract-spec.
      'modules/departments/**/*.{controller,resolver,client,mapper}.ts',
      'modules/invitations/**/*.{controller,resolver,client,mapper}.ts',
      'modules/organizations/**/*.{controller,resolver,client,mapper}.ts',
      'modules/roles/**/*.{controller,resolver,client,mapper}.ts',
      'modules/sessions/**/*.{controller,resolver,client,mapper}.ts',
      'modules/tickets/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/platform-guard-order.contract-spec.
      'common/guards/super-admin.guard.ts',
      // test/gateway-contract/specs/platform.contract-spec.
      'modules/platform/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/realtime.contract-spec.
      'modules/realtime/agents.ts',
      'modules/realtime/realtime.gateway.ts',
      // test/gateway-contract/specs/sessions.contract-spec.
      'modules/sessions/sessions.service.ts',
      // test/gateway-contract/specs/socket-refusals.contract-spec.
      'common/decorators/secure-gateway.decorator.ts',
      'modules/realtime/dto/**',
      // test/gateway-contract/specs/user-admin.contract-spec.
      'modules/users/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/webhook-throttle.contract-spec.
      'common/decorators/skip-every-tier.decorator.ts',
      // test/modules/ai.e2e-spec.
      'modules/tickets/ai.service.ts',
      // test/modules/analytics.e2e-spec.
      'modules/analytics/**/*.{controller,resolver,client,mapper}.ts',
      'modules/analytics/analytics.service.ts',
      'modules/analytics/dto/**',
      // test/modules/assignments,tickets.e2e-spec.
      'modules/tickets/assignments.service.ts',
      // test/modules/audit-logs.e2e-spec.
      'modules/audit-logs/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/auth,remembered-devices.e2e-spec.
      'common/guards/jwt-2fa.guard.ts',
      // test/modules/auth,sweeps/permission-guard.e2e-spec.
      'common/guards/jwt-auth.guard.ts',
      // test/modules/auth.e2e-spec.
      'common/guards/guest.guard.ts',
      'common/guards/two-factor-enrollment.guard.ts',
      'strategies/jwt-2fa.strategy.ts',
      'strategies/jwt.strategy.ts',
      // test/modules/billing.e2e-spec.
      'common/decorators/org-access.decorator.ts',
      'modules/billing/**/*.{controller,resolver,client,mapper}.ts',
      'modules/billing/plan-change.guard.ts',
      'modules/billing/webhooks.controller.ts',
      // test/modules/cache,entity-cache.e2e-spec.
      'common/decorators/cacheable.decorator.ts',
      // test/modules/cache.e2e-spec.
      'common/decorators/require-permission-for-query.decorator.ts',
      'common/guards/query-permission.guard.ts',
      // test/modules/chat.e2e-spec.
      'modules/chat/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/client-errors.e2e-spec.
      'common/guards/optional-jwt-auth.guard.ts',
      // test/modules/cors.e2e-spec.
      'common/middleware/json-body.middleware.ts',
      // test/modules/documents.e2e-spec.
      'modules/documents/dto/**',
      // test/modules/entity-cache.e2e-spec.
      'common/decorators/invalidate-cache.decorator.ts',
      // test/modules/feedback.e2e-spec.
      'modules/feedback/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/graphql.e2e-spec.
      'common/graphql/depth-limit.rule.ts',
      'common/graphql/enums.ts',
      'modules/tickets/dto/**',
      // test/modules/health,graphql.e2e-spec.
      'modules/health/version.resolver.ts',
      // test/modules/health.e2e-spec.
      'modules/health/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/ingestion-jobs.e2e-spec.
      'modules/ingestion-jobs/**/*.{controller,resolver,client,mapper}.ts',
      'modules/ingestion-jobs/ingestion-jobs.service.ts',
      // test/modules/knowledge.e2e-spec.
      'modules/knowledge/**/*.{controller,resolver,client,mapper}.ts',
      'modules/knowledge/knowledge-articles.service.ts',
      'modules/knowledge/knowledge.service.ts',
      // test/modules/metrics.e2e-spec.
      'modules/metrics/metrics.registry.ts',
      // test/modules/notifications.e2e-spec.
      'modules/notifications/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/platform-jobs.e2e-spec.
      'common/decorators/response-message.decorator.ts',
      'modules/platform-jobs/**/*.{controller,resolver,client,mapper}.ts',
      'modules/platform-jobs/platform-jobs.client.ts',
      'modules/platform-jobs/platform-jobs.service.ts',
      // test/modules/platform-organizations,platform-plans,platform-finance.e2e-spec.
      'modules/platform/platform.mapper.ts',
      // test/modules/realtime,realtime-replicas.e2e-spec.
      'modules/realtime/ai-stream.service.ts',
      'modules/realtime/socket-store.ts',
      // test/modules/realtime.e2e-spec.
      'common/guards/smart-throttler.guard.ts',
      'modules/realtime/ticket-access.service.ts',
      // test/modules/throttler,auth.e2e-spec.
      'common/decorators/auth-throttle.decorator.ts',
      // test/modules/webhook-endpoints.e2e-spec.
      'modules/webhook-endpoints/**/*.{controller,resolver,client,mapper}.ts',
      // test/sweeps/cookie.e2e-spec.
      'modules/auth/jwt-cookie.service.ts',
      // test/sweeps/cors-contract,cors.e2e-spec.
      'common/config/cors.config.ts',
      // test/sweeps/openapi,sweeps/cors-contract,sweeps/security-headers,throttler,graphql.e2e-spec.
      'common/config/swagger.config.ts',
      // test/sweeps/openapi,sweeps/dto-contract,sweeps/permission-guard.e2e-spec.
      'common/decorators/api-response.decorator.ts',
      // test/sweeps/openapi.e2e-spec.
      'common/config/markdown-contract.config.ts',
      // test/sweeps/permission-guard.e2e-spec.
      'common/decorators/require-permission.decorator.ts',
      'common/guards/permission.guard.ts',
      // test/sweeps/response-envelope.e2e-spec.
      'common/interceptors/transform.interceptor.ts',
      // DTO bounds: test/sweeps/openapi.e2e-spec, which pins the published
      // document (each Published* decorator publishes what it validates).
      'modules/auth/dto/**',
      'modules/billing/dto/**',
      'modules/chat/dto/**',
      'modules/client-errors/dto/**',
      'modules/departments/dto/**',
      'modules/feedback/dto/**',
      'modules/invitations/dto/**',
      'modules/knowledge/dto/**',
      'modules/notifications/dto/**',
      'modules/organizations/dto/**',
      'modules/platform-jobs/dto/**',
      'modules/platform/dto/**',
      'modules/roles/dto/**',
      'modules/users/dto/**',
      'modules/webhook-endpoints/dto/**',
    ],
    // 97.84% at its final run (concurrency 1).
    floor: 94,
  },
  // The gateway's common/graphql (schema setup, loaders, query cost) and
  // common/cache, which the loaders read through.
  'api-gateway-graphql': {
    only: ['common/graphql/**/*.ts', 'common/cache/**/*.ts'],
    dir: 'services/api-gateway',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
      // The published schemas some rows hold the routes against.
      '/docs/reference/schema.gql',
      '/docs/reference/openapi.json',
      // The parity and route fixtures the inbound-email and org-access rows read.
      '/test/fixtures/inbound-email',
      '/test/fixtures/lifecycle/org-access-routes.json',
      // The producers some rows pair with: plan-usage.composer.spec and
      // entity-writers.spec read auth-service's source.
      '/services/auth-service/src/modules/billing/plan-admin.service.ts',
      '/services/auth-service/src/modules/users/users.service.ts',
      '/services/auth-service/src/modules/departments/departments.service.ts',
      // env.validation.spec holds the sending address to notification-service's.
      '/services/notification-service/.env.test',
    ],
    skip: [
      'common/decorators/**',
      'common/config/**',
      // Its spec reads this source as TEXT to hold the pattern literal to its
      // docblock, which Stryker's instrumented copy no longer is.
      'common/decorators/no-emoji.decorator.ts',
      // Its own matrix entry, `api-gateway-inbound-email`: its parity and fuzz
      // fixtures run some two hundred tests per mutant.
      'modules/inbound-email/**',
      // The process entrypoint only: booted by test/system and CI's images job.
      'main.ts',
      // Nest module wiring.
      '**/*.module.ts',
      // Each works only through a booted gateway; the spec named above each
      // group fails when the file is flipped by hand.
      // test/gateway-contract/specs/auth.contract-spec.
      'modules/auth/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/client-errors.contract-spec.
      'modules/client-errors/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/documents.contract-spec.
      'modules/documents/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/email-verified-order.contract-spec.
      'common/guards/email-verified.guard.ts',
      // test/gateway-contract/specs/explicit-null.contract-spec.
      'common/decorators/optional.decorator.ts',
      // test/gateway-contract/specs/graphql-documents.contract-spec.
      'common/graphql/loaders/document.loader.ts',
      // test/gateway-contract/specs/http-metrics.contract-spec.
      'modules/metrics/http-metrics.middleware.ts',
      // test/gateway-contract/specs/job-gauge.contract-spec.
      'modules/metrics/job-metrics.collector.ts',
      // test/gateway-contract/specs/org-lifecycle.contract-spec.
      'common/interceptors/organization-status.interceptor.ts',
      // test/gateway-contract/specs/origin-check.contract-spec.
      'common/middleware/origin.middleware.ts',
      // test/gateway-contract/specs/otp.contract-spec.
      'modules/otp/**/*.{controller,resolver,client,mapper}.ts',
      'modules/otp/otp.service.ts',
      // test/gateway-contract/specs/permission-coverage.contract-spec.
      'modules/departments/**/*.{controller,resolver,client,mapper}.ts',
      'modules/invitations/**/*.{controller,resolver,client,mapper}.ts',
      'modules/organizations/**/*.{controller,resolver,client,mapper}.ts',
      'modules/roles/**/*.{controller,resolver,client,mapper}.ts',
      'modules/sessions/**/*.{controller,resolver,client,mapper}.ts',
      'modules/tickets/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/platform-guard-order.contract-spec.
      'common/guards/super-admin.guard.ts',
      // test/gateway-contract/specs/platform.contract-spec.
      'modules/platform/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/realtime.contract-spec.
      'modules/realtime/agents.ts',
      'modules/realtime/realtime.gateway.ts',
      // test/gateway-contract/specs/sessions.contract-spec.
      'modules/sessions/sessions.service.ts',
      // test/gateway-contract/specs/socket-refusals.contract-spec.
      'common/decorators/secure-gateway.decorator.ts',
      'modules/realtime/dto/**',
      // test/gateway-contract/specs/user-admin.contract-spec.
      'modules/users/**/*.{controller,resolver,client,mapper}.ts',
      // test/gateway-contract/specs/webhook-throttle.contract-spec.
      'common/decorators/skip-every-tier.decorator.ts',
      // test/modules/ai.e2e-spec.
      'modules/tickets/ai.service.ts',
      // test/modules/analytics.e2e-spec.
      'modules/analytics/**/*.{controller,resolver,client,mapper}.ts',
      'modules/analytics/analytics.service.ts',
      'modules/analytics/dto/**',
      // test/modules/assignments,tickets.e2e-spec.
      'modules/tickets/assignments.service.ts',
      // test/modules/audit-logs.e2e-spec.
      'modules/audit-logs/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/auth,remembered-devices.e2e-spec.
      'common/guards/jwt-2fa.guard.ts',
      // test/modules/auth,sweeps/permission-guard.e2e-spec.
      'common/guards/jwt-auth.guard.ts',
      // test/modules/auth.e2e-spec.
      'common/guards/guest.guard.ts',
      'common/guards/two-factor-enrollment.guard.ts',
      'strategies/jwt-2fa.strategy.ts',
      'strategies/jwt.strategy.ts',
      // test/modules/billing.e2e-spec.
      'common/decorators/org-access.decorator.ts',
      'modules/billing/**/*.{controller,resolver,client,mapper}.ts',
      'modules/billing/plan-change.guard.ts',
      'modules/billing/webhooks.controller.ts',
      // test/modules/cache,entity-cache.e2e-spec.
      'common/decorators/cacheable.decorator.ts',
      // test/modules/cache.e2e-spec.
      'common/decorators/require-permission-for-query.decorator.ts',
      'common/guards/query-permission.guard.ts',
      // test/modules/chat.e2e-spec.
      'modules/chat/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/client-errors.e2e-spec.
      'common/guards/optional-jwt-auth.guard.ts',
      // test/modules/cors.e2e-spec.
      'common/middleware/json-body.middleware.ts',
      // test/modules/documents.e2e-spec.
      'modules/documents/dto/**',
      // test/modules/entity-cache.e2e-spec.
      'common/decorators/invalidate-cache.decorator.ts',
      // test/modules/feedback.e2e-spec.
      'modules/feedback/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/graphql.e2e-spec.
      'common/graphql/depth-limit.rule.ts',
      'common/graphql/enums.ts',
      'modules/tickets/dto/**',
      // test/modules/health,graphql.e2e-spec.
      'modules/health/version.resolver.ts',
      // test/modules/health.e2e-spec.
      'modules/health/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/ingestion-jobs.e2e-spec.
      'modules/ingestion-jobs/**/*.{controller,resolver,client,mapper}.ts',
      'modules/ingestion-jobs/ingestion-jobs.service.ts',
      // test/modules/knowledge.e2e-spec.
      'modules/knowledge/**/*.{controller,resolver,client,mapper}.ts',
      'modules/knowledge/knowledge-articles.service.ts',
      'modules/knowledge/knowledge.service.ts',
      // test/modules/metrics.e2e-spec.
      'modules/metrics/metrics.registry.ts',
      // test/modules/notifications.e2e-spec.
      'modules/notifications/**/*.{controller,resolver,client,mapper}.ts',
      // test/modules/platform-jobs.e2e-spec.
      'common/decorators/response-message.decorator.ts',
      'modules/platform-jobs/**/*.{controller,resolver,client,mapper}.ts',
      'modules/platform-jobs/platform-jobs.client.ts',
      'modules/platform-jobs/platform-jobs.service.ts',
      // test/modules/platform-organizations,platform-plans,platform-finance.e2e-spec.
      'modules/platform/platform.mapper.ts',
      // test/modules/realtime,realtime-replicas.e2e-spec.
      'modules/realtime/ai-stream.service.ts',
      'modules/realtime/socket-store.ts',
      // test/modules/realtime.e2e-spec.
      'common/guards/smart-throttler.guard.ts',
      'modules/realtime/ticket-access.service.ts',
      // test/modules/throttler,auth.e2e-spec.
      'common/decorators/auth-throttle.decorator.ts',
      // test/modules/webhook-endpoints.e2e-spec.
      'modules/webhook-endpoints/**/*.{controller,resolver,client,mapper}.ts',
      // test/sweeps/cookie.e2e-spec.
      'modules/auth/jwt-cookie.service.ts',
      // test/sweeps/cors-contract,cors.e2e-spec.
      'common/config/cors.config.ts',
      // test/sweeps/openapi,sweeps/cors-contract,sweeps/security-headers,throttler,graphql.e2e-spec.
      'common/config/swagger.config.ts',
      // test/sweeps/openapi,sweeps/dto-contract,sweeps/permission-guard.e2e-spec.
      'common/decorators/api-response.decorator.ts',
      // test/sweeps/openapi.e2e-spec.
      'common/config/markdown-contract.config.ts',
      // test/sweeps/permission-guard.e2e-spec.
      'common/decorators/require-permission.decorator.ts',
      'common/guards/permission.guard.ts',
      // test/sweeps/response-envelope.e2e-spec.
      'common/interceptors/transform.interceptor.ts',
      // DTO bounds: test/sweeps/openapi.e2e-spec, which pins the published
      // document (each Published* decorator publishes what it validates).
      'modules/auth/dto/**',
      'modules/billing/dto/**',
      'modules/chat/dto/**',
      'modules/client-errors/dto/**',
      'modules/departments/dto/**',
      'modules/feedback/dto/**',
      'modules/invitations/dto/**',
      'modules/knowledge/dto/**',
      'modules/notifications/dto/**',
      'modules/organizations/dto/**',
      'modules/platform-jobs/dto/**',
      'modules/platform/dto/**',
      'modules/roles/dto/**',
      'modules/users/dto/**',
      'modules/webhook-endpoints/dto/**',
    ],
    // 94.46% at its final run (concurrency 1).
    floor: 91,
  },
  // The inbound-email module alone: each of its mutants runs its parity and
  // fuzz fixtures, some two hundred tests.
  'api-gateway-inbound-email': {
    only: ['modules/inbound-email/**/*.ts'],
    dir: 'services/api-gateway',
    reads: [
      '/packages/core/src',
      '/packages/nest-common/src',
      '/packages/grpc-proto/src',
      // The published schemas some rows hold the routes against.
      '/docs/reference/schema.gql',
      '/docs/reference/openapi.json',
      // The parity and route fixtures the inbound-email and org-access rows read.
      '/test/fixtures/inbound-email',
      '/test/fixtures/lifecycle/org-access-routes.json',
      // The producers some rows pair with: plan-usage.composer.spec and
      // entity-writers.spec read auth-service's source.
      '/services/auth-service/src/modules/billing/plan-admin.service.ts',
      '/services/auth-service/src/modules/users/users.service.ts',
      '/services/auth-service/src/modules/departments/departments.service.ts',
      // env.validation.spec holds the sending address to notification-service's.
      '/services/notification-service/.env.test',
    ],
    skip: [
      // Its spec reads this source as TEXT to hold the pattern literal to its
      // docblock, which Stryker's instrumented copy no longer is.
      'common/decorators/no-emoji.decorator.ts',
      // The webhook's signature check and its routing: the inbound-email and
      // inbound-email-routing e2e specs and inbound-email.contract-spec.
      'modules/inbound-email/resend-inbound.service.ts',
      'modules/inbound-email/inbound-email.service.ts',
      // Nest module wiring.
      'modules/inbound-email/inbound-email.module.ts',
    ],
    // 88.25% at its final run (concurrency 1).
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
      // Raw SQL: messages.e2e-spec, "a lost answer".
      'modules/messages/lost-answers.ts',
      'modules/ticket-access/ticket-access.service.ts',
      'modules/ai-client/ledger-client.service.ts',
      // tickets.e2e-spec.
      'modules/tickets/tickets.service.ts',
      // opening-attachments.e2e-spec, "a retried create".
      'modules/tickets/create-claims.ts',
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
    ...(PACKAGES[name].testRegex && {
      config: { testRegex: PACKAGES[name].testRegex },
    }),
    ...(PACKAGES[name].testMatch && {
      config: { testMatch: PACKAGES[name].testMatch },
    }),
  },
  // `jest.vm-modules.ts` refuses to start Jest without it.
  testRunnerNodeArgs: ['--experimental-vm-modules'],
  coverageAnalysis: 'perTest',
  // A fresh worker every 50 mutants. With perTest coverage the Jest runner
  // keeps each test file's realm alive after it finishes (stryker-js#6253), so
  // one worker grew past 4 GB over a run; restarting it bounds that growth
  // (at 100, two workers still reached 2 GB each).
  maxTestRunnerReuse: PACKAGES[name].reuse ?? 50,
  concurrency: 2,
  mutate: [
    // `only` narrows an entry to part of its source, for a target split into
    // CI matrix entries; each part keeps its own report and floor.
    ...(PACKAGES[name].only ?? ['**/*.ts']).map((glob) => `${dir}/src/${glob}`),
    `!${dir}/src/**/*.spec.ts`,
    `!${dir}/src/**/*.spec.tsx`,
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
    '/apps/*',
    '/docs/*',
    '/docs/reference/*',
    ...keep.map((path) => `!${path}`),
    'dist',
    '.next',
    // The app's native project (Gradle output) and its Firebase client
    // config, a secret: never copied into the sandbox.
    '/apps/mobile/android',
    '/apps/mobile/ios',
    '/apps/mobile/google-services.json',
  ],
  tempDirName: join(homedir(), '.cache', 'synapsedesk-stryker'),
  incremental: true,
  incrementalFile: `${reports}/incremental.json`,
  thresholds: { break: PACKAGES[name].floor },
  reporters: ['html', 'json', 'clear-text', 'progress'],
  htmlReporter: { fileName: `${reports}/index.html` },
  jsonReporter: { fileName: `${reports}/mutation.json` },
};
