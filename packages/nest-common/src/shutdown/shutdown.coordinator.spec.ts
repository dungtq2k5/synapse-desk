import { Logger } from '@nestjs/common';
import { inBackground } from './background-work';
import {
  DRAINING_SERVER_OPTIONS,
  draining,
  SHUTDOWN_DEADLINE_MS,
  ShutdownCoordinator,
} from './shutdown.coordinator';

describe('ShutdownCoordinator', () => {
  it('runs the phases in their order, whatever order they were registered in', async () => {
    const order: string[] = [];
    const coordinator = new ShutdownCoordinator(0);
    coordinator.register('database', 'prisma', () => order.push('prisma'));
    coordinator.register('work', 'consumer', () => order.push('consumer'));
    coordinator.register('stores', 'redis', () => order.push('redis'));
    coordinator.register('accepting', 'grpc', () => order.push('grpc'));
    coordinator.register('messaging', 'jetstream', () =>
      order.push('jetstream'),
    );
    coordinator.register('readiness', 'ready', () => order.push('ready'));

    await coordinator.run();

    expect(order).toEqual([
      'ready',
      'grpc',
      'consumer',
      'jetstream',
      'prisma',
      'redis',
    ]);
    expect(coordinator.completed).toEqual([
      'readiness:ready',
      'accepting:grpc',
      'work:consumer',
      'messaging:jetstream',
      'database:prisma',
      'stores:redis',
    ]);
  });

  it('waits the grace period between readiness and closing the servers', async () => {
    jest.useFakeTimers();
    const order: string[] = [];
    const coordinator = new ShutdownCoordinator(5_000);
    coordinator.register('readiness', 'ready', () => order.push('ready'));
    coordinator.register('accepting', 'grpc', () => order.push('grpc'));

    const running = coordinator.run();
    await jest.advanceTimersByTimeAsync(4_999);
    expect(order).toEqual(['ready']);
    await jest.advanceTimersByTimeAsync(1);
    await running;

    expect(order).toEqual(['ready', 'grpc']);
    jest.useRealTimers();
  });

  it('awaits each step, and a failing one does not stop the rest', async () => {
    const order: string[] = [];
    const coordinator = new ShutdownCoordinator(0);
    coordinator.register('accepting', 'slow', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('slow');
    });
    coordinator.register('work', 'broken', () => {
      throw new Error('broken');
    });
    coordinator.register('stores', 'prisma', () => order.push('prisma'));

    await coordinator.run();

    expect(order).toEqual(['slow', 'prisma']);
  });

  it('runs once, however often it is asked', async () => {
    let runs = 0;
    const coordinator = new ShutdownCoordinator(0);
    coordinator.register('stores', 'prisma', () => (runs += 1));

    await Promise.all([coordinator.run(), coordinator.run()]);
    await coordinator.run();

    expect(runs).toBe(1);
  });
});

describe('a slow shutdown', () => {
  let error: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  const taking = (ms: number) => () =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  it('**closes the steps of one phase side by side**, and the next phase after the slowest', async () => {
    const coordinator = new ShutdownCoordinator(0);
    const order: string[] = [];
    const slow = (name: string, ms: number) => async () => {
      order.push(`${name} starts`);
      await taking(ms)();
      order.push(`${name} ends`);
    };
    coordinator.register('work', 'worker a', slow('a', 3_000));
    coordinator.register('work', 'worker b', slow('b', 1_000));
    coordinator.register('database', 'prisma', () => order.push('prisma'));

    const running = coordinator.run();
    await jest.advanceTimersByTimeAsync(3_000);
    await jest.advanceTimersByTimeAsync(0);
    await running;

    expect(order).toEqual([
      'a starts',
      'b starts',
      'b ends',
      'a ends',
      'prisma',
    ]);
    // Named in the order they registered, whichever ended first.
    expect(coordinator.completed).toEqual([
      'work:worker a',
      'work:worker b',
      'database:prisma',
    ]);
  });

  it('**is cut at the deadline, the grace period included**, naming what was unfinished', async () => {
    const coordinator = new ShutdownCoordinator(5_000);
    const cut = jest.fn();
    const failed = jest.fn();
    coordinator.onDeadline = cut;
    coordinator.onFailure = failed;
    coordinator.register('accepting', 'grpc server', taking(10_000));
    coordinator.register('work', 'stuck', () => new Promise(() => undefined));
    coordinator.register('work', 'done', taking(1_000));
    coordinator.register('database', 'prisma', () => undefined);

    const running = coordinator.run();
    await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS - 1);
    expect(cut).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await running;

    expect(cut).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    expect(error.mock.calls).toEqual([
      [
        `Shutdown cut off after ${SHUTDOWN_DEADLINE_MS} ms, unfinished: work:stuck, database:prisma`,
      ],
    ]);
    expect(coordinator.completed).toEqual(['accepting:grpc server']);
  });

  it('**names background work still running when it is cut**', async () => {
    const coordinator = new ShutdownCoordinator(SHUTDOWN_DEADLINE_MS - 1_000);
    let end!: () => void;
    inBackground(new Promise<void>((resolve) => (end = resolve)));
    coordinator.register('stores', 'redis', () => undefined);

    const running = coordinator.run();
    await jest.advanceTimersByTimeAsync(SHUTDOWN_DEADLINE_MS);
    await running;
    end();

    expect(error).toHaveBeenCalledWith(
      `Shutdown cut off after ${SHUTDOWN_DEADLINE_MS} ms, unfinished: stores:redis, work:background work`,
    );
  });

  it('one that ends in time leaves no timer behind', async () => {
    const coordinator = new ShutdownCoordinator(0);
    const cut = jest.fn();
    coordinator.onDeadline = cut;
    coordinator.register('stores', 'redis', () => undefined);
    await coordinator.run();

    expect(jest.getTimerCount()).toBe(0);
    expect(cut).not.toHaveBeenCalled();
  });
});

describe('a zero grace period', () => {
  afterEach(() => jest.useRealTimers());

  it('**closes the servers at once, setting no timer**', async () => {
    jest.useFakeTimers();
    const coordinator = new ShutdownCoordinator(0);
    coordinator.register('readiness', 'ready', () => undefined);
    coordinator.register('accepting', 'grpc', () => undefined);

    // With fake timers, any wait would hang here until advanced.
    await coordinator.run();

    expect(jest.getTimerCount()).toBe(0);
    expect(coordinator.completed).toEqual([
      'readiness:ready',
      'accepting:grpc',
    ]);
  });
});

describe('draining', () => {
  it('adds the graceful-shutdown options to a transport, keeping its own', () => {
    expect(
      draining({ transport: 'nats', options: { servers: ['nats://x'] } }),
    ).toEqual({
      transport: 'nats',
      options: { servers: ['nats://x'], ...DRAINING_SERVER_OPTIONS },
    });
  });
});
