import { refuseRealProviders } from '@synapsedesk/testing/real-providers';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { obliterateQueues } from '@synapsedesk/testing/queues';
import { AppModule } from '../../src/app.module';
import { OrganizationStatusPublisher } from '../../src/modules/organizations/organization-status.publisher';
import { SchedulerProcessor } from '../../src/modules/scheduler/scheduler.processor';
import { PrismaService } from '../../src/modules/prisma/prisma.service';
import { DatabaseSeeder } from '../../src/modules/prisma/database.seeder';
import { NotificationPublisher } from '../../src/modules/notifications/notification-publisher.service';
import {
  SystemRoleName,
  FREE_PLAN_SEED,
  SCHEDULER_QUEUE,
} from '@synapsedesk/contracts';
import { AuditPublisher } from '@synapsedesk/nest-common';
import { randomUUID } from 'node:crypto';
import { StorageReferenceService } from '../../src/modules/storage-client/storage-reference.service';
import { signedUploadHeaders } from '@synapsedesk/testing/upload';

/**
 * The global roles the seeder owns — the ONLY `organization_id IS NULL` roles
 * `reset()` preserves. Anything else with a null tenant was created by a test
 * through the platform API and must go.
 *
 * Safe to interpolate into SQL: these are compile-time enum values, not input.
 */
const SEEDED_ROLE_NAMES: string[] = Object.values(SystemRoleName);

export type E2eFixture = {
  moduleRef: TestingModule;
  prisma: PrismaService;
  /**
   * Spies on the two NATS publishers.
   *
   * Both are fire-and-forget by design — they emit and never await — so there
   * is nothing downstream a test could observe. Spying is not a shortcut here;
   * it is the only way to assert that a password change told the user, or that
   * a platform action recorded `organizationId: null`. Installed by the
   * bootstrap so every suite spies on the same instance the services actually
   * hold.
   */
  notifications: {
    sendEmail: jest.SpyInstance;
    sendSms: jest.SpyInstance;
  };
  audit: { record: jest.SpyInstance; recordSystem: jest.SpyInstance };
  /** `organization.status_changed`, stubbed like the publishers above. */
  statusChanged: jest.SpyInstance;
  /**
   * Spies on the storage-service boundary.
   *
   * Stubbed for the same reason NATS is: `StorageReferenceService` speaks gRPC
   * to a separate process that this suite does not run. Left real, every call
   * would fail the deadline and `resolveReadUrls` would swallow it into `{}` —
   * so an avatar assertion would pass or fail for reasons having nothing to do
   * with the code under test.
   *
   * `resolveReadUrls` returns a recognizable fake signed URL per path, which is
   * what lets a test assert the response carries a URL rather than the raw
   * `organizations/...` object path.
   */
  storage: {
    presignAvatar: jest.SpyInstance;
    confirmAvatar: jest.SpyInstance;
    resolveReadUrls: jest.SpyInstance;
    emitSuperseded: jest.SpyInstance;
  };
  /** TRUNCATE every tenant table, re-seed, and clear the spies. Call in `beforeEach`. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
};

/** The stand-in a stubbed `resolveReadUrls` hands back for a given path. */
export const signedUrlFor = (objectPath: string): string =>
  `https://signed.test/${objectPath}?X-Goog-Signature=stub`;

/**
 * Boots the real auth-service wiring — real Prisma, real services, real
 * seeder — against the TEST database (see .env.test).
 *
 * Nothing is mocked. That is the point of this layer: the unit layer already
 * proves the service does what it says with a fake repository, and every bug
 * this suite is meant to catch (partial unique indexes, transaction atomicity,
 * `ON DELETE` behavior, concurrent writes racing to the same constraint) is
 * invisible to a mock by construction.
 */
export async function bootstrapE2eTest(): Promise<E2eFixture> {
  // A developer's .env.test.local or shell can carry a real credential: refuse
  // to start, naming it, rather than reach the provider.
  refuseRealProviders();

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  // A boot that throws below (a module-init hook, the seed, a worker that
  // never readies) still closes the module: its database, Redis and NATS
  // clients are open by then, and left open they keep Jest from exiting,
  // hanging the whole gate rather than failing the suite.
  try {
    const prisma = moduleRef.get(PrismaService);
    const seeder = moduleRef.get(DatabaseSeeder);

    // `compile()` alone does not run `onModuleInit`, so nothing has connected
    // yet. `init()` fires the module lifecycle (PrismaService.$connect) without
    // creating an HTTP server or a gRPC listener — neither of which this layer
    // wants bound.
    await moduleRef.init();

    // The live BullMQ worker, stopped. `SchedulerProcessor` is a real
    // `@Processor` against the same Redis the tests use, and its repeats fire on
    // a CRON — so a suite running across the top of an hour would have the
    // invitation sweep execute underneath it. Same discipline as ticket-service
    // and ingestion-service, and `waitUntilReady()` first for the same reason:
    // closing a worker mid-connect leaves a socket nobody owns and Jest hangs.
    const { worker } = moduleRef.get(SchedulerProcessor);
    await worker.waitUntilReady();
    await worker.close();

    // Explicit, rather than relying on OnApplicationBootstrap: SEED_ON_BOOTSTRAP
    // is false in .env.test precisely so there is ONE seeding path. This call is
    // also what applies the partial unique indexes that live outside
    // schema.prisma — skip it and a test asserting `users_org_email_key` rejects
    // a duplicate passes for the wrong reason, because the index was never there.
    await seeder.seed();

    // Stubbed, not merely observed: `mockImplementation(() => {})` stops the real
    // publish, so the suite needs no live NATS broker and cannot leave messages
    // on a developer's queue. The call record is what the assertions read.
    const notificationPublisher = moduleRef.get(NotificationPublisher);
    const auditPublisher = moduleRef.get(AuditPublisher);

    const notifications = {
      sendEmail: jest
        .spyOn(notificationPublisher, 'sendEmail')
        .mockImplementation(() => {}),
      sendSms: jest
        .spyOn(notificationPublisher, 'sendSms')
        .mockImplementation(() => {}),
    };
    const audit = {
      record: jest.spyOn(auditPublisher, 'record').mockImplementation(() => {}),
      // Stubbed for the same reason as `record`, and it was NOT before: the
      // expired-lock sweep publishes through this one, so its events were
      // reaching a real broker from the test suite.
      recordSystem: jest
        .spyOn(auditPublisher, 'recordSystem')
        .mockImplementation(() => {}),
    };

    const statusChanged = jest
      .spyOn(moduleRef.get(OrganizationStatusPublisher), 'publish')
      .mockImplementation(() => {});

    const storageReference = moduleRef.get(StorageReferenceService);
    const storage = {
      presignAvatar: jest
        .spyOn(storageReference, 'presignAvatar')
        .mockImplementation((_input, context) =>
          Promise.resolve({
            uploadUrl: 'https://upload.test/signed',
            uploadMethod: 'PUT',
            uploadHeaders: signedUploadHeaders('image/png', 2048),
            objectPath: `organizations/${context.organizationId ?? 'no-tenant'}/avatars/${context.sub ?? 'no-actor'}/${randomUUID()}.png`,
            expiresAt: new Date(Date.now() + 15 * 60 * 1000),
          }),
        ),
      confirmAvatar: jest
        .spyOn(storageReference, 'confirmAvatar')
        .mockResolvedValue(undefined),
      resolveReadUrls: jest
        .spyOn(storageReference, 'resolveReadUrls')
        .mockImplementation((objectPaths: string[]) =>
          Promise.resolve(
            Object.fromEntries(
              objectPaths.filter(Boolean).map((p) => [p, signedUrlFor(p)]),
            ),
          ),
        ),
      emitSuperseded: jest
        .spyOn(storageReference, 'emitSuperseded')
        .mockImplementation(() => {}),
    };

    const config = moduleRef.get(ConfigService);
    const seededAccounts = [
      config.getOrThrow<string>('SYSTEM_USER_EMAIL'),
      config.getOrThrow<string>('SUPER_ADMIN_EMAIL'),
    ];

    const reset = async (): Promise<void> => {
      // Deliberately DELETE-with-predicate rather than TRUNCATE, for two reasons
      // that are not stylistic.
      //
      // First: `RolesService` memoizes the four global system role ids for the
      // process lifetime — a sound assumption in production, where the seeder
      // writes them once and nothing ever deletes them. Wiping and re-seeding
      // between tests mints NEW ids the memo does not know about, and the next
      // registration fails with "Expected 1 records to be connected, found only
      // 0" from deep inside `tx.user.create`. Preserving the rows keeps the ids
      // stable, which is also what production actually looks like.
      //
      // Second: `TRUNCATE organizations CASCADE` would take `users` with it in
      // full — CASCADE truncates every REFERENCING table, not just the matching
      // rows — and that includes the Super Admin and the system user.
      //
      // Order is child-to-parent. The tenant-user delete cascades to their
      // sessions, OTPs, backup codes and role links on its own, but the explicit
      // deletes above it also clear rows belonging to the preserved accounts.
      await prisma.$transaction([
        // The `deleted_by_id` columns are ON DELETE RESTRICT and they point the
        // WRONG WAY for a delete sweep: an organization references the user who
        // soft-deleted it, and that user references the organization. There is no
        // ordering that satisfies both, so the audit pointers are cleared first.
        // They are the only fields being discarded here that a test could have
        // set, and no test asserts on them after a reset.
        prisma.$executeRawUnsafe(
          'UPDATE organizations SET deleted_by_id = NULL',
        ),
        prisma.$executeRawUnsafe('UPDATE departments SET deleted_by_id = NULL'),
        prisma.$executeRawUnsafe('UPDATE users SET deleted_by_id = NULL'),

        // Billing events reference organizations with ON DELETE SetNull, so they
        // would survive the sweep as orphans and the idempotency test would then
        // hit a UNIQUE violation on a re-used event id from a previous test.
        // The heartbeat. Not tenant data, but a row surviving into
        // the next test carries its consecutive_failures with it.
        prisma.$executeRawUnsafe('DELETE FROM job_runs'),
        prisma.$executeRawUnsafe('DELETE FROM billing_events'),
        // No foreign key, so deleting the organizations never reaches it: a
        // surviving row hands the next test a generation it didn't bump.
        prisma.$executeRawUnsafe('DELETE FROM limit_alert_generations'),

        // The plan catalog, child-to-parent. Not tenant data, but it IS test
        // data now that the catalog is a table rather than a constant — and a
        // surviving row collides on `stripe_product_id` the moment the next test
        // seeds it. `organizations.plan_id` is cleared by the organization sweep
        // below, which runs after these.
        //
        // **`subscription_plans.deleted_by_id` needs NO clearing step above**,
        // unlike the three RESTRICT pointers there, and the reason is ORDER: this
        // delete runs before the users sweep, and nothing in `users` points back
        // at a plan. Organizations and users reference each other, so no ordering
        // satisfies both and the pointers must be nulled; plans are a DAG and are
        // simply deleted first. Measured against the test database — a plan
        // soft-deleted by a user sweeps clean with these three statements alone.
        // **Keep this block above the users delete** or that stops being true.
        prisma.$executeRawUnsafe('DELETE FROM subscription_plan_prices'),
        prisma.$executeRawUnsafe('UPDATE organizations SET plan_id = NULL'),
        // Every plan EXCEPT the seeded Free row, which is platform data rather
        // than test data — the seeder creates it at boot and nothing re-runs
        // between suites, so deleting it would leave the free tier missing for
        // every test after the first.
        prisma.$executeRawUnsafe(
          `DELETE FROM subscription_plans WHERE name <> '${FREE_PLAN_SEED.name}'`,
        ),

        prisma.$executeRawUnsafe('DELETE FROM user_departments'),
        prisma.$executeRawUnsafe('DELETE FROM user_invitations'),
        prisma.$executeRawUnsafe('DELETE FROM device_sessions'),
        prisma.$executeRawUnsafe('DELETE FROM otps'),
        prisma.$executeRawUnsafe('DELETE FROM password_reset_tokens'),
        prisma.$executeRawUnsafe('DELETE FROM two_factor_backup_codes'),
        prisma.$executeRawUnsafe('DELETE FROM departments'),

        // Roles BEFORE users: `roles.created_by_id` is RESTRICT, so a tenant role
        // created by a tenant user blocks that user's delete.
        //
        // NOT simply `organization_id IS NOT NULL`. The platform API can mint
        // GLOBAL roles — `organization_id IS NULL`, `is_system_role = true`, the
        // same shape as the seeded four — so a tenant-scope predicate alone
        // preserves them and they accumulate across the whole file. The symptom
        // is remote from the cause: `POST /platform/roles` starts failing with
        // "a global role with that name already exists" in whichever test happens
        // to run second, and the bootstrap's own "seeds exactly four system
        // roles" assertion starts counting six.
        //
        // The seeded set is identified by NAME, which is what `SystemRoleName`
        // is: the enum's values are literally the `roles.name` column contents.
        prisma.$executeRawUnsafe(
          `DELETE FROM roles WHERE organization_id IS NOT NULL OR name NOT IN (${SEEDED_ROLE_NAMES.map(
            (name) => `'${name}'`,
          ).join(', ')})`,
        ),
        prisma.$executeRawUnsafe(
          'DELETE FROM users WHERE organization_id IS NOT NULL',
        ),
        prisma.$executeRawUnsafe('DELETE FROM organizations'),
        // A null tenant means a Super Admin (the CHECK constraint), and tests
        // mint their own through the platform API. Only the two the seeder owns
        // survive; the rest would pile up across runs and push the users a test
        // seeds off the first page of the platform's cross-tenant list.
        prisma.user.deleteMany({
          where: { organizationId: null, email: { notIn: seededAccounts } },
        }),
      ]);

      // Cheap now — everything it creates is already there — but kept because it
      // also re-applies the partial indexes and reconciles role -> permission
      // grants, so a test that damages either cannot leak into the next one.
      await seeder.seed();

      // Cleared here rather than in a separate `afterEach`: a stale call from the
      // previous test is exactly the kind of state that makes an assertion pass
      // for the wrong reason.
      notifications.sendEmail.mockClear();
      notifications.sendSms.mockClear();
      audit.record.mockClear();
      audit.recordSystem.mockClear();
      storage.presignAvatar.mockClear();
      storage.confirmAvatar.mockClear();
      storage.resolveReadUrls.mockClear();
      storage.emitSuperseded.mockClear();
      statusChanged.mockClear();
    };

    const close = async (): Promise<void> => {
      // BEFORE the module closes: the registrar's repeat entries outlive this
      // process otherwise, and the next suite to boot a worker on
      // `scheduler-auth` executes them.
      await obliterateQueues([SCHEDULER_QUEUE.auth]);
      await moduleRef.close();
    };

    return {
      moduleRef,
      prisma,
      notifications,
      audit,
      statusChanged,
      storage,
      reset,
      close,
    };
  } catch (error) {
    await moduleRef.close();
    throw error;
  }
}
