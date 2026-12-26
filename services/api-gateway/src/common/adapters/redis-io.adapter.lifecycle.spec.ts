import {
  SOCKET_PING_INTERVAL_MS,
  SOCKET_PING_TIMEOUT_MS,
} from '@synapsedesk/contracts';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type Redis from 'ioredis';
import type { Server } from 'socket.io';
import { RedisIoAdapter } from './redis-io.adapter';

type Closer = [string, string, () => Promise<void>];

describe('RedisIoAdapter’s servers and lifecycle', () => {
  const build = () => {
    const registered: Closer[] = [];
    const app = {
      get: () => ({
        register: (...args: Closer) => registered.push(args),
      }),
    } as unknown as INestApplicationContext;
    const getOrThrow = jest.fn(() => 'redis://127.0.0.1:1');
    const adapter = new RedisIoAdapter(app, {
      getOrThrow,
    } as unknown as ConfigService);
    return { adapter, registered, getOrThrow };
  };
  const clients = (adapter: RedisIoAdapter) =>
    adapter as unknown as { pubClient: Redis | null; subClient: Redis | null };
  const fakeServer = () => ({ adapter: jest.fn() }) as unknown as Server;
  const spy = (level: 'log' | 'warn' | 'error') =>
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  let superClose: jest.SpyInstance;

  beforeEach(() => {
    jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockImplementation(() => fakeServer());
    superClose = jest
      .spyOn(IoAdapter.prototype, 'close')
      .mockImplementation(() => Promise.resolve());
  });
  afterEach(() => jest.restoreAllMocks());

  it('connects to the configured URL, logs each client’s errors and says it connected', async () => {
    const said = spy('log');
    const failed = spy('error');
    const { adapter, getOrThrow } = build();
    await adapter.connect();
    const { pubClient, subClient } = clients(adapter);

    pubClient!.emit('error', new Error('pub down'));
    subClient!.emit('error', new Error('sub down'));

    expect(getOrThrow).toHaveBeenCalledWith('REDIS_URL');
    expect(failed.mock.calls.map(([message]) => message)).toEqual([
      'Redis pub client error: pub down',
      'Redis sub client error: sub down',
    ]);
    expect(said).toHaveBeenCalledWith('Socket.IO Redis adapter connected');
    await adapter.disconnect();
  });

  it('a connected adapter fans each server out through Redis', async () => {
    spy('log');
    const { adapter } = build();
    await adapter.connect();
    clients(adapter).pubClient!.on('error', () => undefined);
    clients(adapter).subClient!.on('error', () => undefined);

    const server = adapter.createIOServer(0);

    expect(server.adapter).toHaveBeenCalledWith(expect.any(Function));
    await adapter.disconnect();
  });

  it('an adapter never connected warns that events stay on this replica', () => {
    const warned = spy('warn');
    const server = build().adapter.createIOServer(0);

    expect(server.adapter).not.toHaveBeenCalled();
    expect(warned).toHaveBeenCalledWith(
      'Socket.IO is running WITHOUT the Redis adapter — events will not ' +
        'cross replicas. connect() was not awaited before useWebSocketAdapter().',
    );
  });

  it('**sets the heartbeat a client’s wait is counted from**, whatever Socket.IO’s defaults become', () => {
    spy('warn');
    build().adapter.createIOServer(0);

    expect(IoAdapter.prototype.createIOServer).toHaveBeenCalledWith(
      0,
      expect.objectContaining({
        pingInterval: SOCKET_PING_INTERVAL_MS,
        pingTimeout: SOCKET_PING_TIMEOUT_MS,
      }),
    );
  });

  it('registers the servers’ close while accepting and the clients’ with the stores', async () => {
    spy('warn');
    const { adapter, registered } = build();
    const servers = [adapter.createIOServer(0), adapter.createIOServer(0)];

    expect(registered.map(([phase, name]) => [phase, name])).toEqual([
      ['accepting', 'socket server'],
      ['stores', 'socket redis'],
    ]);

    await registered[0][2]();
    await registered[0][2]();
    expect(superClose.mock.calls).toEqual([[servers[0]], [servers[1]]]);

    spy('log');
    await adapter.connect();
    await registered[1][2]();
    expect(clients(adapter)).toMatchObject({
      pubClient: null,
      subClient: null,
    });
  });

  it('Nest’s own close closes the server and the clients, until the shutdown order has', async () => {
    spy('warn');
    spy('log');
    const { adapter, registered } = build();
    const server = adapter.createIOServer(0);
    await adapter.connect();

    await adapter.close(server);
    expect(superClose).toHaveBeenCalledTimes(1);
    expect(clients(adapter).pubClient).toBeNull();

    await registered[0][2]();
    superClose.mockClear();
    await adapter.close(server);
    expect(superClose).not.toHaveBeenCalled();
  });
});
