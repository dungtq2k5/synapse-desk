import { Logger } from '@nestjs/common';
import { ShutdownCoordinator } from '@synapsedesk/nest-common';
import { expectShutdownOrder } from '@synapsedesk/testing/shutdown';
import type { RedisIoAdapter } from '../../src/common/adapters/redis-io.adapter';
import { RedisHealthService } from '../../src/modules/health/redis-health.service';
import { bootstrapRealtimeTest, RealtimeFixture } from '../utils';

/**
 * The gateway's shutdown order, through the real `app.close()` of an app
 * built as `main.ts` builds it (listening, the Redis socket adapter, the NATS
 * relay): readiness red, the grace period, the listeners stop accepting, the
 * work stops, then the Redis clients (gap 78).
 */
describe('the shutdown order (e2e)', () => {
  let fx: RealtimeFixture | undefined;

  const readyUrl = () => `${new URL(fx!.wsUrl).origin}/health/ready`;
  const started = async (graceMs = 0) => {
    fx = await bootstrapRealtimeTest();
    fx.app.get(ShutdownCoordinator).graceMs = graceMs;
    return fx;
  };

  afterEach(async () => {
    await fx?.close();
    fx = undefined;
  });

  it('**closes in the stated order**', async () => {
    const coordinator = (await started()).app.get(ShutdownCoordinator);

    await fx!.close();

    expectShutdownOrder(coordinator.completed, [
      'readiness:readiness red',
      'accepting:realtime closing',
      'accepting:socket server',
      'accepting:event relay',
      'accepting:metrics server',
      'work:revoked-socket sweep',
      'work:ticket-viewers refresh',
      'stores:redis',
      'stores:health redis',
      'stores:throttler redis',
      'stores:socket redis',
    ]);
    // The socket server's flag is set before the socket server closes.
    expect(coordinator.completed.indexOf('accepting:realtime closing')).toBe(
      coordinator.completed.indexOf('accepting:socket server') - 1,
    );
  });

  it('**the HTTP server is closed by the accepting phase, before any later step runs**', async () => {
    const coordinator = (await started()).app.get(ShutdownCoordinator);
    // Nothing in the gateway closes the HTTP listener itself: socket.io's
    // `Server.close()`, in the socket-server step, closes the server it wraps.
    // A library behavior, held here: if an upgrade stops doing it, this fails.
    const server = fx!.app.getHttpServer() as { listening: boolean };
    let listeningAtWork: boolean | undefined;
    coordinator.register('work', 'listening probe', () => {
      listeningAtWork = server.listening;
    });

    await fx!.close();
    fx = undefined;

    expect(listeningAtWork).toBe(false);
  });

  it('**`/health/ready` answers 503 through the grace period, before the port closes**', async () => {
    await started(800);
    expect((await fetch(readyUrl())).status).toBe(200);
    const url = readyUrl();

    const closing = fx!.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Still listening, and saying not ready: the load balancer stops sending.
    expect((await fetch(url)).status).toBe(503);
    await closing;
    fx = undefined;

    await expect(fetch(url)).rejects.toThrow();
  });

  it('**a request in flight when shutdown starts completes**', async () => {
    await started();
    jest
      .spyOn(fx!.app.get(RedisHealthService), 'isReachable')
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return true;
      });

    const inFlight = fetch(readyUrl());
    await new Promise((resolve) => setTimeout(resolve, 100));
    await fx!.close();
    fx = undefined;

    // Answered, not cut, with what it was computing when shutdown began.
    await expect(inFlight).resolves.toMatchObject({ status: 200 });
  });

  it('**a request that never ends is cut after its time**, and holds nothing up', async () => {
    await started();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    (
      Reflect.get(fx!.app, 'config') as {
        getIoAdapter: () => RedisIoAdapter;
      }
    ).getIoAdapter().httpCloseCapMs = 300;
    jest
      .spyOn(fx!.app.get(RedisHealthService), 'isReachable')
      .mockImplementation(() => new Promise(() => undefined));

    const stuck = expect(fetch(readyUrl())).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const began = performance.now();
    await fx!.close();
    fx = undefined;

    expect(performance.now() - began).toBeGreaterThanOrEqual(290);
    await stuck;
    expect(warn).toHaveBeenCalledWith(
      'HTTP requests still in flight after 300 ms; cut off',
    );
    warn.mockRestore();
  });
});
