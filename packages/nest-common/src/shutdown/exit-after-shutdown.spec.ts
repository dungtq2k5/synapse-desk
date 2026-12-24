import { Logger, type INestApplication } from '@nestjs/common';
import { exitAfterShutdown } from './exit-after-shutdown';
import { ShutdownCoordinator } from './shutdown.coordinator';

describe('exitAfterShutdown', () => {
  let coordinator: ShutdownCoordinator;
  let enableShutdownHooks: jest.Mock;
  let once: jest.SpyInstance;

  beforeEach(() => {
    coordinator = new ShutdownCoordinator(0);
    enableShutdownHooks = jest.fn();
    once = jest.spyOn(process, 'once').mockReturnValue(process);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    exitAfterShutdown({
      enableShutdownHooks,
      get: () => coordinator,
    } as unknown as INestApplication);
  });

  afterEach(() => jest.restoreAllMocks());

  it('has Nest exit the process rather than signal it again', () => {
    expect(enableShutdownHooks).toHaveBeenCalledWith([], {
      useProcessExit: true,
    });
  });

  it('leaves the exit code alone when every step closed', async () => {
    coordinator.register('stores', 'redis', () => undefined);

    await coordinator.run();

    expect(once).not.toHaveBeenCalled();
  });

  it('**makes it 1 when a step failed**, once however many did', async () => {
    const before = process.exitCode;
    coordinator.register('stores', 'redis', () => {
      throw new Error('stuck');
    });
    coordinator.register('database', 'prisma', () =>
      Promise.reject(new Error('stuck')),
    );

    await coordinator.run();

    expect(once.mock.calls.map(([event]) => event)).toEqual(['exit']);
    (once.mock.calls[0][1] as () => void)();
    const after = process.exitCode;
    process.exitCode = before;
    expect(after).toBe(1);
  });

  it('**ends the process at once, with 1, when the deadline cut it**', () => {
    const exit = jest
      .spyOn(process, 'exit')
      .mockImplementation(() => undefined as never);

    coordinator.onDeadline!();

    expect(exit.mock.calls).toEqual([[1]]);
  });
});
