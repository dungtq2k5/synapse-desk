import {
  Global,
  Injectable,
  Logger,
  Module,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DiscoveryModule, DiscoveryService } from '@nestjs/core';
import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  ShutdownCoordinator,
} from './shutdown.coordinator';

/** How long a BullMQ worker's current job may run on at shutdown. */
export const WORKER_CLOSE_CAP_MS = 15_000;

/** A BullMQ worker, as `WorkerHost` holds it, without depending on BullMQ. */
type ClosableWorker = {
  name?: string;
  close: (force?: boolean) => Promise<void>;
};

/**
 * Closes every BullMQ worker in the `work` phase: the current job gets
 * {@link WORKER_CLOSE_CAP_MS}, then the close is forced and the stalled-job
 * check retries the job. Found through Nest's discovery (each `WorkerHost`
 * holds a `worker`), so a new processor is covered without registering.
 */
@Injectable()
class BullWorkersShutdown implements OnApplicationBootstrap {
  private readonly logger = new Logger('Shutdown');

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly coordinator: ShutdownCoordinator,
  ) {}

  onApplicationBootstrap(): void {
    const workers = this.discovery
      .getProviders()
      .map(({ instance }) => (instance as { worker?: unknown } | null)?.worker)
      .filter(
        (worker): worker is ClosableWorker =>
          typeof (worker as ClosableWorker | undefined)?.close === 'function',
      );
    for (const worker of workers) {
      this.coordinator.register(
        'work',
        `bullmq ${worker.name ?? 'worker'}`,
        () => this.close(worker),
      );
    }
  }

  private async close(worker: ClosableWorker): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = await Promise.race([
      worker.close().then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), WORKER_CLOSE_CAP_MS);
      }),
    ]);
    clearTimeout(timer);
    if (capped) {
      this.logger.warn(
        `BullMQ worker ${worker.name ?? ''} still busy after ${WORKER_CLOSE_CAP_MS} ms; forcing it closed (the job is retried)`,
      );
      await worker.close(true);
    }
  }
}

/**
 * The shutdown coordinator, for every module to register its close with.
 * Global, so a resource anywhere registers itself; the run is started by
 * {@link ShutdownTrigger}, which each service's `AppModule` provides.
 *
 * `SHUTDOWN_GRACE_MS` (default 5000) is how long readiness is red before the
 * servers close: the readiness probe's period is the floor.
 */
@Global()
@Module({
  imports: [DiscoveryModule],
  providers: [
    {
      provide: ShutdownCoordinator,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new ShutdownCoordinator(
          Number(config.get('SHUTDOWN_GRACE_MS') ?? DEFAULT_SHUTDOWN_GRACE_MS),
        ),
    },
    BullWorkersShutdown,
  ],
  exports: [ShutdownCoordinator],
})
export class ShutdownModule {}

/**
 * Starts the shutdown from the first hook Nest calls on close.
 *
 * **In `AppModule`'s own providers, never a global module's.** Nest destroys
 * modules from the root outward, and global ones last, so a provider of the
 * root module is the first `onModuleDestroy` to run: every phase is done
 * before any resource's own hook (or `dispose`) could close it out of order.
 */
@Injectable()
export class ShutdownTrigger implements OnModuleDestroy {
  constructor(private readonly coordinator: ShutdownCoordinator) {}

  onModuleDestroy(): Promise<void> {
    return this.coordinator.run();
  }
}
