import { ShutdownCoordinator } from './shutdown.coordinator';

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
