import { Inject, Injectable, Logger } from '@nestjs/common';
import { getStorageToken } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { formatErrorMsg, ShutdownCoordinator } from '@synapsedesk/nest-common';
import { RedisService } from '../../common/redis/redis.service';
import type { ThrottlerStorageRedisService } from '../../common/throttler/throttler-storage-redis.service';

/**
 * How long a readiness probe will wait on Redis before calling it down.
 *
 * **A probe that hangs is a probe that fails**. Kubernetes
 * gives a readiness check a few seconds and then counts the timeout as a
 * failure, so an unbounded check does not produce "unknown", it produces
 * not-ready *plus* a request holding a worker for the whole timeout. Bounding it
 * here means the answer is wrong-but-fast rather than right-but-too-late.
 */
const PROBE_TIMEOUT_MS = 1_000;

/**
 * Is Redis reachable from THIS instance?
 *
 * The one dependency that genuinely gates gateway readiness: sessions, the
 * throttler store and the Socket.IO adapter all run through it, so an instance
 * that cannot reach Redis serves errors on nearly every route — and **another
 * instance might not be in that state**.
 *
 * **Its own connection, deliberately.** Reusing the throttler's or the
 * adapter's client inverts the meaning of the check: those queue commands while
 * disconnected and retry, which is right for them and turns a probe into a
 * hang. This one fails fast and never queues.
 *
 * See `docs/decisions/0010-readiness-probes-do-not-cascade.md`.
 */
@Injectable()
export class RedisHealthService {
  private readonly logger = new Logger(RedisHealthService.name);
  private readonly redis: Redis;

  constructor(
    configService: ConfigService,
    coordinator: ShutdownCoordinator,
    private readonly shared: RedisService,
    @Inject(getStorageToken())
    private readonly throttler: ThrottlerStorageRedisService,
  ) {
    this.redis = new Redis(configService.getOrThrow<string>('REDIS_URL'), {
      // One attempt, then answer. A retrying client turns a down dependency
      // into a slow probe, which reads as a timeout rather than as the clean
      // `ready: false` an orchestrator can act on.
      maxRetriesPerRequest: 1,
      commandTimeout: PROBE_TIMEOUT_MS,
      // Without this, a command issued while disconnected is BUFFERED and
      // resolves whenever Redis comes back — so the probe would report UP the
      // moment the outage ended, having reported nothing at all during it.
      enableOfflineQueue: false,
      // Nothing else in the process should be affected by this client failing;
      // it exists to observe, not to serve.
      lazyConnect: false,
    });

    // ioredis emits `error` on an unreachable server and an unhandled `error`
    // event on an EventEmitter crashes Node. Logged at debug: during an outage
    // this fires continuously, and a warn per reconnect attempt would bury the
    // one line that matters.
    this.redis.on('error', (error) =>
      this.logger.debug(`Redis health probe error: ${formatErrorMsg(error)}`),
    );
    // Closed with the stores, last (`ShutdownCoordinator`). `disconnect`, not
    // `quit`: a client whose server is unreachable cannot finish a QUIT.
    coordinator.register('stores', 'health redis', () =>
      this.redis.disconnect(),
    );
  }

  /**
   * UP only on a real PONG within {@link PROBE_TIMEOUT_MS}, and only once the
   * clients that serve requests (the shared one, the throttler's) are
   * connected too.
   *
   * **The second half is the boot window.** Those clients have no offline
   * queue, so a request that arrives before their first connect fails open:
   * this probe's own client can be connected while they still aren't.
   */
  async isReachable(): Promise<boolean> {
    if (!(await this.answers())) return false;

    return (
      this.shared.client.status === 'ready' &&
      this.throttler.redis.status === 'ready'
    );
  }

  private async answers(): Promise<boolean> {
    try {
      const pong = await Promise.race([
        this.redis.ping(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('Redis probe timed out')),
            PROBE_TIMEOUT_MS,
          ).unref(),
        ),
      ]);

      return pong === 'PONG';
    } catch (error) {
      this.logger.warn(`Redis is unreachable: ${formatErrorMsg(error)}`);
      return false;
    }
  }
}
