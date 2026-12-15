import { refuseRealProviders } from '@synapsedesk/testing/real-providers';
import { Test, TestingModule } from '@nestjs/testing';
import { obliterateQueues } from '@synapsedesk/testing/queues';
import {
  startFakeResend,
  type FakeResend,
} from '@synapsedesk/testing/fake-resend';
import { ClientProxy } from '@nestjs/microservices';
import { of } from 'rxjs';
import { SCHEDULER_QUEUE } from '@synapsedesk/contracts';
import { NATS_CLIENT, WEBHOOK_QUEUE } from '@synapsedesk/nest-common';
import { AppModule } from '../../src/app.module';
import { PrismaService } from '../../src/modules/prisma/prisma.service';
import { DatabaseSeeder } from '../../src/modules/prisma/database.seeder';

export type E2eFixture = {
  moduleRef: TestingModule;
  prisma: PrismaService;
  /** Every subject this service published during the test. */
  emitted: Array<{ pattern: string; payload: unknown }>;
  /** Where the Resend SDK sends: a send no suite stubbed lands here, never at Resend. */
  resend: FakeResend;
  /** Empty the feed. Call in `beforeEach`. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
};

/**
 * Boots the real notification-service wiring against the TEST database.
 *
 * The collaborators that reach outside the process — auth-service over gRPC and
 * the email provider — are spied on by the suites rather than stubbed here, and
 * the email provider's SDK points at a fake Resend, so a send no suite stubbed
 * never leaves the machine. Spied on rather than stubbed here because what each
 * test wants to control differs: one varies the audience, another asserts on
 * the captured mail.
 *
 * **NATS is the exception and IS stubbed here**, because it is not a
 * collaborator a suite varies: every test wants the same thing from it, which
 * is a record of what was published. A real client would try to reach a broker
 * and every emit would fail identically.
 */
export async function bootstrapE2eTest(): Promise<E2eFixture> {
  const emitted: Array<{ pattern: string; payload: unknown }> = [];

  const natsStub = {
    emit: (pattern: unknown, payload: unknown) => {
      emitted.push({ pattern: String(pattern), payload });

      // A real observable, like the client's, so a caller that subscribes gets
      // a completion rather than hanging. It records on CREATION rather than on
      // subscribe deliberately: the tests here assert what a publisher tried to
      // send, and `emit()` being cold is a property of the production client
      // that `notification-realtime.publisher.ts` already accounts for with its
      // explicit `.subscribe()`.
      return of(undefined);
    },
  } as unknown as ClientProxy;

  // Before the module compiles: the Resend SDK reads `RESEND_BASE_URL` in its
  // constructor, and `EmailService` builds its client with the container.
  const resend = await startFakeResend();
  process.env.RESEND_BASE_URL = resend.url;
  // After the fake: a developer's .env.test.local or shell can carry a real
  // credential, and the run refuses to start, naming it.
  try {
    refuseRealProviders();
  } catch (error) {
    await resend.close();
    throw error;
  }

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(NATS_CLIENT)
    .useValue(natsStub)
    .compile();

  // A boot that throws below (a module-init hook, the seed, a worker that
  // never readies) still closes the module: its database, Redis and NATS
  // clients are open by then, and left open they keep Jest from exiting,
  // hanging the whole gate rather than failing the suite.
  try {
    const prisma = moduleRef.get(PrismaService);

    // `compile()` alone does not fire `onModuleInit`, so nothing has connected.
    await moduleRef.init();

    // Explicit, rather than relying on `OnApplicationBootstrap`:
    // SEED_ON_BOOTSTRAP is false in .env.test precisely so there is ONE seeding
    // path. This is what applies the four PARTIAL indexes — skip it and the
    // idempotency test passes on the service-layer catch alone, proving nothing
    // about the constraint it claims to exercise.
    await moduleRef.get(DatabaseSeeder).seed();

    const reset = async (): Promise<void> => {
      // CASCADE takes `notification_deliveries` with it, which is the point of
      // the FK — a delivery row describing a notification that no longer exists
      // is a row nothing can join back.
      await prisma.$executeRawUnsafe(`
        TRUNCATE TABLE "notification_deliveries", "notification_preferences",
          -- The one-auto-reply-per-day guard. A row surviving into
          -- the next test suppresses that test's first reply, which reads as the
          -- consumer being broken rather than as a dirty fixture.
          "inbound_auto_replies",
          -- Push devices. No FK to the notifications table, so CASCADE does not
          -- reach them: a token surviving into the next test makes a "user with
          -- no devices" case push to somebody, which reads as the gate being
          -- broken rather than as a dirty fixture. (No backticks in here: this
          -- SQL is a template literal, and one would open a substitution.)
          "device_tokens",
          -- The webhook tables. Endpoint rows CASCADE their deliveries, but a
          -- delivery is also keyed by event, so both are named rather than
          -- trusted to a chain.
          "webhook_deliveries", "webhook_endpoints",
          "notifications" RESTART IDENTITY CASCADE;
      `);
      emitted.length = 0;

      // **The queues, every reset — known-gap #7's fix, built in from the first
      // day this service HAS queues rather than retrofitted after a seventh
      // sighting.** The registrar writes a repeat schedule into the shared test
      // Redis at every boot, and a leftover is executed by whichever suite next
      // boots a worker on the queue name — the exact mechanism the gap's sixth
      // sighting proved end to end.
      await obliterateQueues([SCHEDULER_QUEUE.notification, WEBHOOK_QUEUE]);
    };

    const close = async (): Promise<void> => {
      await reset();
      await moduleRef.close();
      await resend.close();
    };

    return { moduleRef, prisma, emitted, resend, reset, close };
  } catch (error) {
    await moduleRef.close();
    await resend.close();
    throw error;
  }
}
