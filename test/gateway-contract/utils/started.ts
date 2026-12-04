/**
 * @file Everything this test file started (gateways, fake peers, fake
 * vendors), stopped by one shared teardown (`teardown.setup.ts`) once the
 * file's own hooks have run.
 *
 * A spec's `afterAll` stops what it started, but it stops at its first throw:
 * a gateway that never launched leaves its variable unset, `gateway.stop()`
 * throws, and every server after it in that hook keeps listening, so Jest
 * can't exit. The shared teardown doesn't depend on that hook getting far.
 *
 * Each `stop()` is safe to call twice, so the two teardowns never fight.
 */

type Stoppable = { stop: () => Promise<void> };

const running = new Set<Stoppable>();

/** Registers something for the shared teardown, and returns it. */
export function track<T extends Stoppable>(started: T): T {
  running.add(started);

  return started;
}

/** A stop that runs once; later calls get the first call's promise. */
export function once(stop: () => Promise<void>): () => Promise<void> {
  let stopping: Promise<void> | undefined;

  return () => (stopping ??= stop());
}

/** A NATS connection a spec opened, closed at the end unless the spec already did. */
export function trackNats<
  T extends { isClosed: () => boolean; close: () => Promise<void> },
>(connection: T): T {
  track({
    stop: once(async () => {
      if (!connection.isClosed()) await connection.close();
    }),
  });

  return connection;
}

/** A Redis client a spec opened, disconnected at the end unless the spec already did. */
export function trackRedis<
  T extends { status: string; disconnect: () => void },
>(client: T): T {
  track({
    stop: once(() => {
      if (client.status !== 'end') client.disconnect();

      return Promise.resolve();
    }),
  });

  return client;
}

/**
 * Stops everything still registered, latest first, and waits for all of it:
 * one failure to stop doesn't leave the rest running.
 */
export async function stopEverything(): Promise<void> {
  const all = [...running].reverse();
  running.clear();
  const results = await Promise.allSettled(
    all.map((started) => started.stop()),
  );
  const failed = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failed.length > 0) {
    throw new AggregateError(
      failed.map((result) => result.reason as unknown),
      `${failed.length} of ${all.length} harness servers failed to stop`,
    );
  }
}
