import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { INestApplicationContext } from '@nestjs/common';
import type Redis from 'ioredis';
import { failOpenLines } from '@synapsedesk/testing/fail-open';
import { BOUNDED_REDIS_OPTIONS } from '../redis/bounded-options';
import { RedisIoAdapter } from './redis-io.adapter';

/** An adapter connected to a port nothing listens on: the clients only exist. */
async function connected(): Promise<RedisIoAdapter> {
  const app = {
    get: () => ({ register: jest.fn() }),
  } as unknown as INestApplicationContext;
  const config = {
    getOrThrow: () => 'redis://127.0.0.1:1',
  } as unknown as ConfigService;
  const adapter = new RedisIoAdapter(app, config);
  await adapter.connect();

  return adapter;
}

const clients = (adapter: RedisIoAdapter) =>
  adapter as unknown as { pubClient: Redis; subClient: Redis };

describe('RedisIoAdapter, while Redis is down (known gap 80)', () => {
  let adapter: RedisIoAdapter;
  beforeEach(async () => {
    adapter = await connected();
    const { pubClient, subClient } = clients(adapter);
    for (const client of [pubClient, subClient]) {
      client.on('error', () => undefined);
    }
  });
  afterEach(() => adapter.disconnect());

  it('**the publisher is bounded like every client a request waits on**', () => {
    expect(clients(adapter).pubClient.options).toMatchObject(
      BOUNDED_REDIS_OPTIONS,
    );
  });

  it("**the subscriber queues its boot subscribe, and inherits none of the publisher's bounds**", () => {
    const { options } = clients(adapter).subClient;

    expect(options.enableOfflineQueue).toBe(true);
    expect(options.maxRetriesPerRequest).toBeNull();
    expect(options.commandTimeout).toBeUndefined();
  });

  it('**closing while Redis is down returns at once: nothing waits on a queued QUIT**', async () => {
    const closed = await Promise.race([
      adapter.disconnect().then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('held'), 1_000)),
    ]);

    expect(closed).toBe('closed');
  });

  it('**a failed subscribe is logged loud, and is not an unhandled rejection**', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { subClient } = clients(adapter);
    // A refused subscribe: the offline queue off, as on a bounded client.
    subClient.options.enableOfflineQueue = false;

    const subscribed = subClient.subscribe('channel');
    await expect(subscribed).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));

    // Only the subscribe's line: the clients' own connection errors may land
    // in the same window, and are not this row's business.
    const lines = error.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('subscribe'));
    expect(lines).toEqual([
      expect.stringContaining('Socket.IO adapter subscribe failed'),
    ]);
    expect(failOpenLines(lines.join('\n'))).toEqual(lines);
    error.mockRestore();
  });
});
