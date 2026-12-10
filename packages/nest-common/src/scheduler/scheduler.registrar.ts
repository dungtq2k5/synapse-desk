import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import {
  jobsOwnedBy,
  repeatJobId,
  SCHEDULE_CRON,
  SCHEDULED_JOB_OPTIONS,
  type ScheduledJobName,
  type SchedulerService,
} from '@synapsedesk/contracts';
import { formatErrorMsg } from '../utils/format-error';

/**
 * The one BullMQ call the registrar makes, typed structurally: nest-common has
 * no bullmq dependency, and a service's `Queue` satisfies this.
 */
export type SchedulerQueue = {
  upsertJobScheduler(
    jobSchedulerId: string,
    repeatOpts: { pattern: string },
    jobTemplate: {
      name: string;
      data: Record<string, never>;
      opts: typeof SCHEDULED_JOB_OPTIONS;
    },
  ): Promise<unknown>;
};

/**
 * Registers a service's repeat entries on boot. Each service binds it with
 * `useFactory`, passing its scheduler queue and its name.
 *
 * **`onApplicationBootstrap`, not `onModuleInit`.** The first scheduled tick
 * can arrive as soon as the entry exists, and it calls into jobs across several
 * modules; registering before every module has initialized invites a job that
 * fires against a half-built dependency graph.
 *
 * **Stable `jobId`s, which is the whole trick.** Without one, every deploy adds
 * another repeat entry for the same cron and the job quietly begins running
 * twice, then three times, then once per deploy this month — with no error
 * anywhere, because each run individually succeeds. With one, re-registering is
 * idempotent and a redeploy REPLACES the schedule.
 */
export class SchedulerRegistrar implements OnApplicationBootstrap {
  private readonly logger = new Logger(SchedulerRegistrar.name);

  constructor(
    private readonly queue: SchedulerQueue,
    private readonly service: SchedulerService,
  ) {}

  /**
   * Every job this service owns, from {@link JOB_SERVICE}.
   *
   * Iterated rather than listed: naming them here made adding a job a
   * four-place edit with only three places checked, and the unchecked one
   * produced a job `/platform/jobs` expected and BullMQ had never heard of.
   */
  async onApplicationBootstrap(): Promise<void> {
    for (const name of jobsOwnedBy(this.service)) {
      await this.register(name);
    }
  }

  /**
   * One repeat entry, idempotently.
   *
   * A failure here is logged rather than thrown: a service that will not boot
   * because Redis was briefly unavailable is a worse outcome than one whose
   * schedule is missing — and the staleness alert is what catches the
   * latter. Throwing would also make the failure mode "no service at all"
   * rather than "no rollups", which is a strictly larger blast radius.
   */
  private async register(name: ScheduledJobName): Promise<void> {
    const pattern = SCHEDULE_CRON[name];

    try {
      // `upsertJobScheduler` rather than `add({ repeat })`: the scheduler id is
      // EXPLICIT, so re-registering is an update by name rather than a
      // deduplication that happens to work out. The legacy form derives its key
      // by hashing the repeat options — which means changing a cron pattern
      // leaves the OLD entry in place and adds a second one, and the job starts
      // running on both schedules with nothing to indicate it.
      await this.queue.upsertJobScheduler(
        // The stable id — see the class docblock. No colons: BullMQ uses them
        // as its own Redis key delimiter and rejects an id containing one,
        // which fails as "the schedule silently did not register".
        repeatJobId(name),
        { pattern },
        {
          name,
          data: {},
          opts: SCHEDULED_JOB_OPTIONS,
        },
      );

      this.logger.log(`Scheduled '${name}' (${pattern})`);
    } catch (error) {
      this.logger.error(
        `Could not schedule '${name}': ${formatErrorMsg(error)}`,
      );
    }
  }
}
