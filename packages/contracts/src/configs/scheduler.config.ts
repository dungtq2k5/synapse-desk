/**
 * @file The scheduler
 *
 * Background jobs run as BullMQ repeatable jobs rather than `@Cron`, so a
 * service with three replicas fires each schedule once rather than three times.
 */

/**
 * The queue each service schedules on. One per service — see the warning below.
 *
 * @example
 * BullModule.registerQueue({ name: SCHEDULER_QUEUE.auth });
 */
// **Never share one queue between services.** BullMQ hands a job to whichever
// worker claims it first and a worker cannot decline one it does not recognize,
// so a shared name lets `ledger-hourly` arrive at ticket-service, hit its
// unknown-job branch, return, and be recorded as a success. Replicas of ONE
// service on one queue is the mechanism working as designed; two services on
// one queue silently deletes work.
//
// Hyphen, not colon: `new Queue('scheduler:auth')` throws, because `:` is
// BullMQ's own Redis key delimiter.
export const SCHEDULER_QUEUE = {
  auth: 'scheduler-auth',
  ticket: 'scheduler-ticket',
  ingestion: 'scheduler-ingestion',
  notification: 'scheduler-notification',
} as const;

/** Which service owns a queue — the key side of {@link SCHEDULER_QUEUE}. */
export type SchedulerService = keyof typeof SCHEDULER_QUEUE;

/**
 * Job names — the string a repeat entry is registered under and the worker
 * switches on.
 */
// No colons: BullMQ rejects a custom job id containing one, and the failure
// looks like "the schedule silently did not register".
export const SCHEDULED_JOBS = {
  /** ingestion-service, hourly. Draft outcomes, then quota drift. */
  LEDGER_HOURLY: 'ledger-hourly',

  /** ingestion-service, daily. Runs an ordered sequence — see {@link JOB_SEQUENCES}. */
  LEDGER_DAILY: 'ledger-daily',

  /** ticket-service, daily. The ticket and agent rollups. */
  ANALYTICS_DAILY: 'analytics-daily',

  /**
   * ticket-service, hourly. Retries the two calls to ingestion-service that an
   * outage of it would otherwise lose: a confirmed attachment's text
   * extraction, and a sent draft's outcome. Then has storage-service delete
   * abandoned uploads under `pending/`, which this service's uploads produce.
   *
   * **Its own job rather than a step on `ANALYTICS_DAILY`**, for the reason
   * `BILLING_SNAPSHOT` gives: the heartbeat is per job, so a retry failing
   * there would show the rollup as failing. Hourly so an outcome lands before
   * ingestion's 24-hour discarded-draft sweep.
   */
  TICKET_HOURLY: 'ticket-hourly',

  /**
   * auth-service, hourly. Transitions expired invitations to EXPIRED.
   *
   * `seatsInUse()` counts PENDING invitations as reserved seats, so this is
   * what stops a tenant running out of seats nobody is using.
   */
  AUTH_HOURLY: 'auth-hourly',

  /** auth-service, daily. Prunes expired sessions, OTPs and reset tokens. */
  AUTH_DAILY: 'auth-daily',

  /**
   * auth-service, hourly. Reads active subscriptions from Stripe and stores the
   * revenue snapshot `GET /platform/finance` serves.
   *
   * **Its own job rather than a step on `AUTH_HOURLY`, and the heartbeat is
   * what decides it.** `JobRunRecorder.track` records one row per JOB, not per
   * step, so a Stripe outage folded into `AUTH_HOURLY` would report invitation
   * expiry as failing — a job that ran perfectly, red in `/platform/jobs`
   * because something unrelated shares its heartbeat.
   *
   * Hourly because the endpoint reads the snapshot and never Stripe: freshness
   * is bounded by this cadence, and `subscriptions.list` pages at 100 so the
   * read grows with tenant count.
   */
  BILLING_SNAPSHOT: 'billing-snapshot',

  /**
   * ingestion-service, every ten minutes. Re-queues jobs the queue lost or
   * deferred.
   *
   * Not a step on `LEDGER_HOURLY`, and cadence is what decides it: the symptom
   * is "I uploaded a document and nothing happened", normal ingestion is
   * seconds to minutes, and an hour of `PENDING` is indistinguishable from
   * broken.
   */
  INGESTION_RECONCILE: 'ingestion-reconcile',

  /**
   * ingestion-service, hourly. Detects and repairs chunk scope drift.
   *
   * `ScopeWriterService.apply()` writes two stores that cannot share a
   * transaction. Its ordering makes a partial failure safe in the direction
   * that matters, and nothing has ever checked that the second write landed —
   * so every failure mode ends at a durable, silent inconsistency.
   *
   * **Not a step on `LEDGER_HOURLY`**, on the same test `INGESTION_RECONCILE`
   * applies above: `JOB_SEQUENCES` is for steps whose ORDER is a correctness
   * constraint, and scope reconciliation has no ordering relationship to draft
   * outcomes or quota drift.
   *
   * **Hourly rather than every ten minutes**, and cadence is again what decides
   * it — the cron literal is spelled out rather than quoted here because a
   * `*` followed by `/` ends this comment block. Drift
   * has no user reporting it — that is the whole problem — and the repair is a
   * Qdrant write per affected document. Hourly bounds the exposure window
   * without running a write-heavy sweep 144 times a day to usually find
   * nothing.
   */
  SCOPE_RECONCILE: 'scope-reconcile',

  /**
   * notification-service, daily. Prunes `webhook_deliveries` older than
   * `WEBHOOK_RETENTION_DAYS`.
   *
   * The table is one row per event per endpoint and nothing else bounds it —
   * unlike `notification_deliveries`, which is bounded by notifications, which
   * are bounded by events that involve people. This job is also what made
   * notification-service a scheduled-jobs service at all: the fourth
   * `job_runs` table, the fourth `/platform/jobs` leg, the fourth queue.
   */
  WEBHOOK_RETENTION: 'webhook-retention',

  /**
   * ticket-service, every minute. Hands a question to a person when its answer
   * was lost (a pod that died, a stop that cut it off), `ANSWER_LOST_MS`
   * after it was asked. Someone is waiting on it, hence the cadence.
   */
  ANSWER_HANDOVER: 'answer-handover',
} as const;

export type ScheduledJobName =
  (typeof SCHEDULED_JOBS)[keyof typeof SCHEDULED_JOBS];

/**
 * The BullMQ options every scheduled job is registered with. A run that fails
 * is retried twice within the hour rather than waiting for the next tick.
 * Beyond that the schedule itself is the retry: these jobs recompute a
 * trailing window, so the next run repairs whatever this one missed.
 */
export const SCHEDULED_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: 100,
  removeOnFail: 500,
} as const;

/** Cron expression per job. Daily jobs run at 02:00 UTC for every tenant. */
// One UTC schedule is only correct because the rollups recompute a trailing
// window — see ROLLUP_TRAILING_DAYS. Narrow that to one day and every tenant
// east of UTC silently loses its last day.
export const SCHEDULE_CRON = {
  [SCHEDULED_JOBS.LEDGER_HOURLY]: '0 * * * *',
  [SCHEDULED_JOBS.LEDGER_DAILY]: '0 2 * * *',
  [SCHEDULED_JOBS.ANALYTICS_DAILY]: '0 2 * * *',
  [SCHEDULED_JOBS.TICKET_HOURLY]: '0 * * * *',
  [SCHEDULED_JOBS.AUTH_HOURLY]: '0 * * * *',
  [SCHEDULED_JOBS.AUTH_DAILY]: '0 3 * * *',
  [SCHEDULED_JOBS.BILLING_SNAPSHOT]: '0 * * * *',
  [SCHEDULED_JOBS.INGESTION_RECONCILE]: '*/10 * * * *',
  [SCHEDULED_JOBS.SCOPE_RECONCILE]: '0 * * * *',
  [SCHEDULED_JOBS.WEBHOOK_RETENTION]: '0 4 * * *',
  [SCHEDULED_JOBS.ANSWER_HANDOVER]: '* * * * *',
} as const satisfies Record<ScheduledJobName, string>;

/**
 * The steps each scheduled job runs, in order.
 *
 * One job calling them in sequence — never two cron entries minutes apart,
 * which breaks as soon as the first step runs long.
 */
// **The order is a correctness constraint, and violating it is unrecoverable.**
// Retention drops the arrays that ChunkUsageProjection and
// AiGenerationRollupJob read, and document flags read the
// counters the projection writes.
export const JOB_SEQUENCES = {
  [SCHEDULED_JOBS.LEDGER_DAILY]: [
    'chunk-usage-projection',
    'ai-generation-rollup',
    'document-flags',
    'conflict-sweep',
    // Retention belongs here, LAST, when it is built. Anywhere else in this
    // list destroys the inputs of whatever follows it.
  ],
  [SCHEDULED_JOBS.LEDGER_HOURLY]: ['discarded-draft-sweep', 'quota-reconcile'],
  [SCHEDULED_JOBS.ANALYTICS_DAILY]: ['ticket-rollup'],
  [SCHEDULED_JOBS.TICKET_HOURLY]: [
    'attachment-extraction',
    'draft-outcomes',
    'pending-sweep',
    'create-claims-sweep',
    'confirmed-attachments-sweep',
  ],
  [SCHEDULED_JOBS.AUTH_HOURLY]: ['invitations-expiry'],
  [SCHEDULED_JOBS.AUTH_DAILY]: ['expired-records'],
  [SCHEDULED_JOBS.BILLING_SNAPSHOT]: ['billing-snapshot'],
  [SCHEDULED_JOBS.INGESTION_RECONCILE]: ['ingestion-reconcile'],
  [SCHEDULED_JOBS.SCOPE_RECONCILE]: ['scope-reconcile'],
  [SCHEDULED_JOBS.WEBHOOK_RETENTION]: ['webhook-retention'],
  [SCHEDULED_JOBS.ANSWER_HANDOVER]: ['answer-handover'],
} as const satisfies Record<ScheduledJobName, readonly string[]>;

/** A step a scheduled job runs. */
export type ScheduledJobStep = (typeof JOB_SEQUENCES)[ScheduledJobName][number];

/** What a tracked run is recorded under: a job, or one of its steps. */
export type TrackedJobName = ScheduledJobName | ScheduledJobStep;

/**
 * How many days each daily rollup recomputes.
 *
 * Wider than one day so a missed run self-heals on the next night, and so a
 * tenant whose local day closes after 02:00 UTC is still covered.
 *
 * **`AiGenerationRollupJob` only.** Not for `ChunkUsageProjection`: it ADDS to
 * a counter rather than replacing a row, so any overlapping interval
 * double-counts. It is cursor-driven — see {@link PROJECTION_LAG_MS}.
 */
export const ROLLUP_TRAILING_DAYS = 3;

/**
 * How far behind `now` a cursor-driven projection stops reading.
 *
 * **The one subtlety a cursor has that an overlapping window did not.** Under
 * READ COMMITTED each statement sees rows committed before *it* started, so a
 * generation whose `created_at` is already below the projection's upper bound —
 * but whose transaction commits a moment after the projection's statement began
 * — is invisible to that run. A window that overlapped its predecessor picked
 * such a row up the following night by accident. A cursor cannot: it has moved
 * past that instant, and the row is missed **forever**.
 *
 * Lagging the upper bound is what buys the writer time to commit. Five minutes
 * is generous by orders of magnitude — nothing holds an `ai_generations` insert
 * open for seconds, let alone minutes — and the cost of being generous is only
 * that a generation is counted on the next night instead of this one, which no
 * reader of a lifetime total can observe.
 */
export const PROJECTION_LAG_MS = 5 * 60 * 1000;

/**
 * The interactive-transaction budget for one nightly projection.
 *
 * **An explicit number because the default is 5 s and the shape changed.** A
 * `$transaction([...])` array is a batch with no interactive timeout; the
 * callback form a cursor needs — the lower bound is a READ — is governed by
 * Prisma's `timeout`, and a `P2028` mid-run rolls back the counters AND the
 * cursor, so the next night repeats the same work and fails the same way.
 *
 * Sized for a night's generations, not for history: the backfill is a separate
 * operation for exactly this reason ({@link PROJECTION_BACKFILL_WINDOW_DAYS}).
 */
export const PROJECTION_TRANSACTION_TIMEOUT_MS = 60 * 1000;

/**
 * How many chunk rows one reset statement zeroes.
 *
 * **The reset is the part that locks.** `UPDATE document_chunks SET
 * retrieval_count = 0, citation_count = 0` with no `WHERE` rewrites and
 * row-locks every chunk until the transaction commits — the same table
 * `writeChunkRows` deletes from and inserts into on every upload. Batching it
 * bounds the lock to one statement's worth of rows instead of the corpus.
 */
export const PROJECTION_RESET_BATCH = 5_000;

/**
 * How much of the ledger one backfill transaction consumes.
 *
 * The windows are half-open and disjoint, so adding across them totals the same
 * as one pass — and each commits its own cursor, which makes an interrupted
 * backfill resumable rather than restartable.
 */
export const PROJECTION_BACKFILL_WINDOW_DAYS = 7;

/**
 * Which service registers and runs each schedule.
 *
 * **Exhaustive, and the registrars iterate it** — that pairing is the point.
 * Registering used to be two literal `register()` calls per service, so adding
 * a job to `SCHEDULED_JOBS` gave you a name that `/platform/jobs` expected,
 * that `checkStaleness` monitored, and that BullMQ had never heard of. A job
 * that never runs, produced by the one edit nothing checked — the same shape as
 * the seven uncalled jobs the scheduler work started from.
 *
 * The gateway's `JOB_OWNER` derives from this rather than repeating it, so
 * "which service" is decided once.
 */
export const JOB_SERVICE = {
  [SCHEDULED_JOBS.LEDGER_HOURLY]: 'ingestion',
  [SCHEDULED_JOBS.LEDGER_DAILY]: 'ingestion',
  [SCHEDULED_JOBS.ANALYTICS_DAILY]: 'ticket',
  [SCHEDULED_JOBS.TICKET_HOURLY]: 'ticket',
  [SCHEDULED_JOBS.AUTH_HOURLY]: 'auth',
  [SCHEDULED_JOBS.AUTH_DAILY]: 'auth',
  [SCHEDULED_JOBS.BILLING_SNAPSHOT]: 'auth',
  [SCHEDULED_JOBS.INGESTION_RECONCILE]: 'ingestion',
  [SCHEDULED_JOBS.SCOPE_RECONCILE]: 'ingestion',
  [SCHEDULED_JOBS.WEBHOOK_RETENTION]: 'notification',
  [SCHEDULED_JOBS.ANSWER_HANDOVER]: 'ticket',
} as const satisfies Record<ScheduledJobName, SchedulerService>;

/**
 * Every job one service owns, for its registrar to walk.
 *
 * @example
 * for (const name of jobsOwnedBy('ingestion')) await this.register(name);
 */
export function jobsOwnedBy(
  service: SchedulerService,
): readonly ScheduledJobName[] {
  return Object.values(SCHEDULED_JOBS).filter(
    (name) => JOB_SERVICE[name] === service,
  );
}

/**
 * A repeat entry's stable `jobId`.
 *
 * Pass it when registering a repeatable job so a redeploy replaces the schedule
 * instead of adding a second one that runs alongside it.
 *
 * @example
 * await queue.add(name, {}, { repeat: { pattern }, jobId: repeatJobId(name) });
 */
export function repeatJobId(name: ScheduledJobName): string {
  return `repeat-${name}`;
}
