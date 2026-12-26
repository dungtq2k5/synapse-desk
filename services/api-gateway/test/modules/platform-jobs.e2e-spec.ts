import { faker } from '@faker-js/faker';
import { of, throwError } from 'rxjs';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { SCHEDULED_JOBS, jobsOwnedBy } from '@synapsedesk/contracts';
import { expectedIntervalMs } from '@synapsedesk/core';
import type {
  OrganizationResponse,
  OverviewResponse,
} from '@synapsedesk/grpc-proto';
import {
  API,
  E2eFixture,
  authenticatedAgent,
  bootstrapE2eTest,
  flushTestRedis,
} from '../utils';
import { grpcError, timestamp } from '../fixtures/wire';
import { CacheService } from '../../src/common/cache/cache.service';
import { CACHE_SCOPES } from '../../src/common/config/cache.config';

/**
 * `/platform/jobs`
 *
 * **The endpoint whose absence cost two domains.** Seven scheduled jobs were
 * written correctly and invoked by nothing; every analytics endpoint answered
 * zero, correctly, from empty tables. Nothing failed and nothing alerted,
 * because a job that never runs logs nothing at all.
 *
 * So the property under test here is the one that is easy to get wrong: the
 * health verdict is computed against the jobs this build **expects**, not
 * against the heartbeat rows that happen to come back. A reader that iterates
 * over rows reports a clean bill of health for a scheduler that was never
 * wired.
 */
describe('Platform job health (e2e)', () => {
  let fx: E2eFixture;

  const hoursAgo = (hours: number) =>
    timestamp(new Date(Date.now() - hours * 60 * 60 * 1000));

  const minutesAgo = (minutes: number) =>
    timestamp(new Date(Date.now() - minutes * 60 * 1000));

  const superAdmin = () =>
    authenticatedAgent(fx.app, { isSuperAdmin: true, organizationId: null });

  const healthyTicketRow = () => ({
    jobName: SCHEDULED_JOBS.ANALYTICS_DAILY,
    lastStartedAt: hoursAgo(2),
    lastSucceededAt: hoursAgo(2),
    lastDurationMs: 4_200,
    lastError: undefined,
    consecutiveFailures: 0,
  });

  const healthyIngestionRows = () => [
    {
      // MINUTES, not hours. `ingestion-reconcile` runs `*/10`, so the staleness
      // threshold is twenty minutes — an hour-old success is healthy for the
      // ledger jobs beside it and stale for this one. That the two need
      // different freshness is the whole point of keying `INTERVAL_MS` by cron
      // rather than defaulting to a day.
      jobName: SCHEDULED_JOBS.INGESTION_RECONCILE,
      lastStartedAt: minutesAgo(4),
      lastSucceededAt: minutesAgo(4),
      lastDurationMs: 40,
      lastError: undefined,
      consecutiveFailures: 0,
    },
    {
      jobName: SCHEDULED_JOBS.LEDGER_DAILY,
      lastStartedAt: hoursAgo(2),
      lastSucceededAt: hoursAgo(2),
      lastDurationMs: 9_000,
      lastError: undefined,
      consecutiveFailures: 0,
    },
    {
      jobName: SCHEDULED_JOBS.LEDGER_HOURLY,
      lastStartedAt: hoursAgo(1),
      lastSucceededAt: hoursAgo(1),
      lastDurationMs: 120,
      lastError: undefined,
      consecutiveFailures: 0,
    },
    {
      // Hourly like the ledger job above, so an hour-old success is healthy and
      // two hours is stale. **Every name in `SCHEDULED_JOBS` needs a row here**
      // — test 2 asserts that all of them report healthy, so a job added to the
      // registry without one arrives as never-ran and fails a test about
      // something else entirely.
      jobName: SCHEDULED_JOBS.SCOPE_RECONCILE,
      lastStartedAt: hoursAgo(1),
      lastSucceededAt: hoursAgo(1),
      lastDurationMs: 800,
      lastError: undefined,
      consecutiveFailures: 0,
    },
  ];

  /**
   * Every job auth-service owns, each a half-interval old.
   *
   * **Derived rather than listed**, which pays off the note on
   * `SCOPE_RECONCILE` above: test 2 asserts that every name in
   * `SCHEDULED_JOBS` reports healthy, so a literal list here turns "somebody
   * added an auth job" into a failure in a test about job health.
   *
   * Half of each job's own expected interval, so the age is healthy for an
   * hourly job and for a daily one without either being spelled out — a fixed
   * `hoursAgo(1)` would go stale the day a ten-minute auth job is added.
   */
  const healthyRowsFor = (service: Parameters<typeof jobsOwnedBy>[0]) =>
    jobsOwnedBy(service).map((jobName) => {
      const at = timestamp(
        new Date(Date.now() - expectedIntervalMs(jobName) / 2),
      );

      return {
        jobName,
        lastStartedAt: at,
        lastSucceededAt: at,
        lastDurationMs: 30,
        lastError: undefined,
        consecutiveFailures: 0,
      };
    });

  /**
   * Every leg's healthy rows. ticket-service's beyond `ANALYTICS_DAILY`
   * (`TICKET_HOURLY`, …) are derived like auth's, so a new ticket job needs no
   * fixture edit either.
   */
  const healthyRows = () => ({
    ticket: [
      healthyTicketRow(),
      ...healthyRowsFor('ticket').filter(
        ({ jobName }) => jobName !== SCHEDULED_JOBS.ANALYTICS_DAILY,
      ),
    ],
    ingestion: healthyIngestionRows(),
    auth: healthyRowsFor('auth'),
    // The fourth leg — outbound webhooks made notification-service a
    // scheduled-jobs service. Derived from `jobsOwnedBy`, like auth, so a
    // second notification job needs no fixture edit here.
    notification: healthyRowsFor('notification'),
  });

  const stubHealthy = () => {
    const rows = healthyRows();

    fx.stubs.analytics.getJobHealth.mockReturnValue(of({ items: rows.ticket }));
    fx.stubs.ledger.getAiJobHealth.mockReturnValue(
      of({ items: rows.ingestion }),
    );
    fx.stubs.platform.getAuthJobHealth.mockReturnValue(
      of({ items: rows.auth }),
    );
    fx.stubs.notification.getNotificationJobHealth.mockReturnValue(
      of({ items: rows.notification }),
    );
  };

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // The fourth leg's healthy default. Tests that vary ONE service's health
    // re-stub that service; leaving notification healthy keeps those tests
    // about the service they name rather than about `WEBHOOK_RETENTION`
    // reporting never-ran because nobody stubbed the leg that carries it.
    fx.stubs.notification.getNotificationJobHealth.mockReturnValue(
      of({ items: healthyRowsFor('notification') }),
    );
  });

  afterAll(() => fx.close());

  describe('access', () => {
    it('1. is SUPER ADMIN only', async () => {
      stubHealthy();

      const tenantAdmin = authenticatedAgent(fx.app, {
        permissionCodes: ['organization.read'],
      });

      const response = await tenantAdmin.get(`${API}/platform/jobs`);

      expect(response.status).toBe(403);
      expect(response.body.error).toBe(
        'Platform administration access required!',
      );
    });
  });

  describe('health', () => {
    it('2. reports every expected job as healthy when all have run', async () => {
      // The fixture first: a job added to `SCHEDULED_JOBS` without a healthy
      // row here would report never-ran below, as a bare `false`.
      const stubbed = new Set(
        Object.values(healthyRows())
          .flat()
          .map(({ jobName }) => jobName),
      );
      expect(
        Object.values(SCHEDULED_JOBS)
          .filter((name) => !stubbed.has(name))
          .map((name) => `no heartbeat row for ${name}`),
      ).toEqual([]);

      stubHealthy();

      const response = await superAdmin()
        .get(`${API}/platform/jobs`)
        .expect(200);

      const items = response.body.data.items;
      expect(items.map((item: { jobName: string }) => item.jobName)).toEqual(
        expect.arrayContaining(Object.values(SCHEDULED_JOBS)),
      );
      expect(
        items.every((item: { health: string }) => item.health === 'healthy'),
      ).toBe(true);
      expect(response.body.data.degraded).toBe(false);
    });

    it('3. **a job with NO heartbeat row reports never-ran** — the actual bug', async () => {
      // ticket-service answers with an EMPTY list: the service is up, the table
      // is there, and the scheduler was never wired. This is the precise state
      // this system was in for two domains, and the one an implementation that
      // iterates over returned rows reports as "nothing wrong".
      fx.stubs.analytics.getJobHealth.mockReturnValue(of({ items: [] }));
      fx.stubs.ledger.getAiJobHealth.mockReturnValue(
        of({ items: healthyIngestionRows() }),
      );
      fx.stubs.platform.getAuthJobHealth.mockReturnValue(
        of({ items: healthyRowsFor('auth') }),
      );

      const response = await superAdmin()
        .get(`${API}/platform/jobs`)
        .expect(200);

      const daily = response.body.data.items.find(
        (item: { jobName: string }) =>
          item.jobName === SCHEDULED_JOBS.ANALYTICS_DAILY,
      );

      expect(daily.health).toBe('never-ran');
      expect(daily.lastSucceededAt).toBeNull();
      expect(response.body.data.degraded).toBe(true);
    });

    it('4. a job whose last success is old reports stale', async () => {
      fx.stubs.analytics.getJobHealth.mockReturnValue(
        of({
          items: [{ ...healthyTicketRow(), lastSucceededAt: hoursAgo(24 * 5) }],
        }),
      );
      fx.stubs.ledger.getAiJobHealth.mockReturnValue(
        of({ items: healthyIngestionRows() }),
      );
      fx.stubs.platform.getAuthJobHealth.mockReturnValue(
        of({ items: healthyRowsFor('auth') }),
      );

      const response = await superAdmin()
        .get(`${API}/platform/jobs`)
        .expect(200);

      const daily = response.body.data.items.find(
        (item: { jobName: string }) =>
          item.jobName === SCHEDULED_JOBS.ANALYTICS_DAILY,
      );
      expect(daily.health).toBe('stale');
      expect(response.body.data.degraded).toBe(true);
    });

    it('5. a job that is failing reports WHY, and keeps its last success', async () => {
      // `failing` rather than `stale` when we know the reason: same urgency,
      // different place to look. And the previous success survives, because
      // "broken since Tuesday" is the information worth having.
      const lastGood = hoursAgo(24 * 4);

      fx.stubs.analytics.getJobHealth.mockReturnValue(
        of({
          items: [
            {
              ...healthyTicketRow(),
              lastSucceededAt: lastGood,
              lastError: 'relation "ticket_daily_stats" does not exist',
              consecutiveFailures: 4,
            },
          ],
        }),
      );
      fx.stubs.ledger.getAiJobHealth.mockReturnValue(
        of({ items: healthyIngestionRows() }),
      );
      fx.stubs.platform.getAuthJobHealth.mockReturnValue(
        of({ items: healthyRowsFor('auth') }),
      );

      const response = await superAdmin()
        .get(`${API}/platform/jobs`)
        .expect(200);

      const daily = response.body.data.items.find(
        (item: { jobName: string }) =>
          item.jobName === SCHEDULED_JOBS.ANALYTICS_DAILY,
      );
      expect(daily.health).toBe('failing');
      expect(daily.consecutiveFailures).toBe(4);
      expect(daily.lastError).toContain('ticket_daily_stats');
      expect(daily.lastSucceededAt).not.toBeNull();
    });

    it('6. **an unreachable service is UNAVAILABLE, not never-ran**', async () => {
      // The distinction matters: "never ran" is a wiring bug somebody should
      // fix now, and "cannot ask" is an outage that says nothing about the
      // schedule. Conflating them pages the wrong person about the wrong thing.
      fx.stubs.analytics.getJobHealth.mockReturnValue(
        of({ items: [healthyTicketRow()] }),
      );
      fx.stubs.ledger.getAiJobHealth.mockReturnValue(
        throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'down')),
      );
      fx.stubs.platform.getAuthJobHealth.mockReturnValue(
        of({ items: healthyRowsFor('auth') }),
      );

      const response = await superAdmin()
        .get(`${API}/platform/jobs`)
        .expect(200);

      expect(response.body.data.unavailable).toEqual(['ingestion-service']);
      expect(response.body.data.degraded).toBe(true);
      // And the ingestion jobs are absent rather than libelled as never-ran.
      const names = response.body.data.items.map(
        (item: { jobName: string }) => item.jobName,
      );
      expect(names).toContain(SCHEDULED_JOBS.ANALYTICS_DAILY);
      expect(names).not.toContain(SCHEDULED_JOBS.LEDGER_DAILY);
    });
  });

  describe('manual run and backfill', () => {
    it('7. **run is a POST, and it reaches the owning service**', async () => {
      // Not a GET. It creates work; a GET is something a browser prefetch or an
      // automatic retry can trigger with nobody asking.
      fx.stubs.analytics.runRollup.mockReturnValue(
        of({ tenants: 3, ticketRows: 40, agentRows: 12 }),
      );

      const response = await superAdmin()
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.ANALYTICS_DAILY}/run`)
        .send({ reason: 'Nightly run missed' })
        .expect(200);

      expect(fx.stubs.analytics.runRollup).toHaveBeenCalledTimes(1);
      // The reason goes down to the service, which audits the run.
      expect(fx.stubs.analytics.runRollup.mock.calls[0][0]).toEqual({
        reason: 'Nightly run missed',
      });
      expect(response.body.data).toMatchObject({
        service: 'ticket-service',
        tenants: 3,
        rows: 52,
      });
      // The route's own `@ResponseMessage`, not the default or a neighbor's.
      expect(response.body.message).toBe('Job run complete');
    });

    it('8. the ledger job routes to INGESTION, not to ticket-service', async () => {
      fx.stubs.ledger.runAiRollup.mockReturnValue(of({ tenants: 2, rows: 9 }));

      await superAdmin()
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.LEDGER_DAILY}/run`)
        .send({ reason: 'Nightly run missed' })
        .expect(200);

      expect(fx.stubs.ledger.runAiRollup).toHaveBeenCalledTimes(1);
      expect(fx.stubs.analytics.runRollup).not.toHaveBeenCalled();
    });

    it('9. an unknown job name is a 400, not a silent 200 with zeros', async () => {
      // A typo that returned 200 with zeros is indistinguishable from a job
      // that ran and found nothing — the confusion this whole surface exists to
      // remove.
      const response = await superAdmin()
        .post(`${API}/platform/jobs/not-a-job/run`)
        .send({ reason: 'Try' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe(
        "'not-a-job' is not a job that can be triggered by hand!",
      );
      expect(fx.stubs.analytics.runRollup).not.toHaveBeenCalled();
    });

    it('9b. **a run REQUIRES a reason**, and nothing is run without one', async () => {
      await superAdmin()
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.ANALYTICS_DAILY}/run`)
        .send({})
        .expect(400);

      expect(fx.stubs.analytics.runRollup).not.toHaveBeenCalled();
    });

    it('10. **a backfill REQUIRES a reason**', async () => {
      // It rewrites numbers somebody may already have acted on, and "why" is
      // the only part a reader cannot reconstruct from the rows afterwards.
      const response = await superAdmin()
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.ANALYTICS_DAILY}/backfill`)
        .send({ from: '2026-01-01', to: '2026-01-31' });

      expect(response.status).toBe(400);
      expect(response.body.error).toContain('a backfill must say why');
      expect(fx.stubs.analytics.runRollup).not.toHaveBeenCalled();
    });

    it('11. a backfill passes the RANGE through to the owning service', async () => {
      // The range is what makes this safe to expose: the jobs are idempotent
      // over an explicit window, which is the property that makes correcting a
      // rollup bug possible at all.
      fx.stubs.analytics.runRollup.mockReturnValue(
        of({ tenants: 1, ticketRows: 30, agentRows: 0 }),
      );

      const response = await superAdmin()
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.ANALYTICS_DAILY}/backfill`)
        .send({
          from: '2026-01-01',
          to: '2026-01-31',
          reason: 'deflection denominator fix',
        })
        .expect(200);

      // A different decorator, a different message: no constant passes both.
      expect(response.body.message).toBe('Backfill complete');

      expect(fx.stubs.analytics.runRollup).toHaveBeenCalledWith(
        expect.objectContaining({
          from: '2026-01-01',
          to: '2026-01-31',
          reason: 'deflection denominator fix',
        }),
        expect.anything(),
      );
    });

    it('**11b. a backfill can be one organization’s, on both jobs**', async () => {
      const organizationId = faker.string.uuid();
      fx.stubs.analytics.runRollup.mockReturnValue(
        of({ tenants: 1, ticketRows: 3, agentRows: 0 }),
      );
      fx.stubs.ledger.runAiRollup.mockReturnValue(of({ tenants: 1, rows: 3 }));

      for (const job of [
        SCHEDULED_JOBS.ANALYTICS_DAILY,
        SCHEDULED_JOBS.LEDGER_DAILY,
      ]) {
        await superAdmin()
          .post(`${API}/platform/jobs/${job}/backfill`)
          .send({
            from: '2026-01-01',
            to: '2026-01-31',
            reason: 'a journey’s organization',
            organizationId,
          })
          .expect(200);
      }

      for (const stub of [
        fx.stubs.analytics.runRollup,
        fx.stubs.ledger.runAiRollup,
      ]) {
        expect(stub).toHaveBeenCalledWith(
          expect.objectContaining({ organizationId }),
          expect.anything(),
        );
      }
    });

    describe('the analytics pages after a backfill', () => {
      const RANGE = 'from=2026-01-01&to=2026-01-31';
      const [mine, theirs] = [faker.string.uuid(), faker.string.uuid()];

      /** What `organizationId` reads for a past range, the service answering `created`. */
      const reads = async (organizationId: string, created: number) => {
        fx.stubs.analytics.getOverview.mockReturnValue(
          of({ ticketsCreated: created } as OverviewResponse),
        );
        const response = await authenticatedAgent(fx.app, {
          organizationId,
          permissionCodes: ['analytics.read'],
        })
          .get(`${API}/analytics/overview?${RANGE}`)
          .expect(200);
        return (response.body as { data: { ticketsCreated: number } }).data
          .ticketsCreated;
      };
      const JOBS = [
        SCHEDULED_JOBS.ANALYTICS_DAILY,
        SCHEDULED_JOBS.LEDGER_DAILY,
      ];
      const backfill = (job: string, organizationId?: string) =>
        superAdmin().post(`${API}/platform/jobs/${job}/backfill`).send({
          from: '2026-01-01',
          to: '2026-01-31',
          reason: 'Rollups lost part of each day',
          organizationId,
        });

      beforeEach(async () => {
        await flushTestRedis();
        fx.stubs.organization.getCurrentOrganization.mockReturnValue(
          of({ maxAnalyticsRangeDays: 400 } as OrganizationResponse),
        );
        fx.stubs.analytics.runRollup.mockReturnValue(
          of({ tenants: 1, ticketRows: 3, agentRows: 0 }),
        );
        fx.stubs.ledger.runAiRollup.mockReturnValue(
          of({ tenants: 1, rows: 3 }),
        );
        expect([await reads(mine, 10), await reads(theirs, 10)]).toEqual([
          10, 10,
        ]);
      });

      it.each(JOBS)(
        '**11d. %s for one organization: its opened range is read again, another’s isn’t**',
        async (job) => {
          await backfill(job, mine).expect(200);

          expect(await reads(mine, 12)).toBe(12);
          expect(await reads(theirs, 12)).toBe(10);
        },
      );

      it.each(JOBS)(
        '**11e. %s for every organization: every opened range is read again**',
        async (job) => {
          await backfill(job).expect(200);

          expect(await reads(mine, 12)).toBe(12);
          expect(await reads(theirs, 12)).toBe(12);
        },
      );

      it('11f. a run that fails part-way clears too: some days are already rewritten', async () => {
        fx.stubs.analytics.runRollup.mockReturnValue(
          throwError(() => grpcError(GrpcStatus.DEADLINE_EXCEEDED, 'too slow')),
        );

        await backfill(SCHEDULED_JOBS.ANALYTICS_DAILY).expect(504);

        expect(await reads(mine, 12)).toBe(12);
      });

      it('11g. nothing but analytics is cleared', async () => {
        const cache = fx.app.get(CacheService);
        const roles = { organizationId: mine, scope: CACHE_SCOPES.roles };
        await cache.wrap(roles, 60, () => Promise.resolve('kept'));

        await backfill(SCHEDULED_JOBS.ANALYTICS_DAILY, mine).expect(200);
        await backfill(SCHEDULED_JOBS.LEDGER_DAILY).expect(200);

        expect(
          await cache.wrap(roles, 60, () => Promise.resolve('read again')),
        ).toBe('kept');
      });
    });

    it('11c. an organization that isn’t an id is a 400', async () => {
      await superAdmin()
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.ANALYTICS_DAILY}/backfill`)
        .send({
          from: '2026-01-01',
          to: '2026-01-31',
          reason: 'typo',
          organizationId: 'acme',
        })
        .expect(400);

      expect(fx.stubs.analytics.runRollup).not.toHaveBeenCalled();
    });

    it('12. a reversed range is rejected before it reaches a service', async () => {
      await superAdmin()
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.ANALYTICS_DAILY}/backfill`)
        .send({ from: '2026-03-31', to: '2026-01-01', reason: 'oops' })
        .expect(400);

      expect(fx.stubs.analytics.runRollup).not.toHaveBeenCalled();
    });

    it('13. a tenant admin cannot trigger a cross-tenant sweep', async () => {
      const tenantAdmin = authenticatedAgent(fx.app, {
        permissionCodes: ['organization.update'],
      });

      const response = await tenantAdmin
        .post(`${API}/platform/jobs/${SCHEDULED_JOBS.ANALYTICS_DAILY}/run`)
        .send({ reason: 'Try' });

      expect(response.status).toBe(403);
      expect(response.body.error).toBe(
        'Platform administration access required!',
      );
      expect(fx.stubs.analytics.runRollup).not.toHaveBeenCalled();
    });
  });
});
