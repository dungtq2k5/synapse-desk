import { Logger } from '@nestjs/common';
import { backgroundWorkDone, inBackground } from './background-work';
import { ShutdownCoordinator } from './shutdown.coordinator';

/** A promise and the function that settles it. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

describe('inBackground', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('**holds the shutdown between `work` and `messaging`** until it settles', async () => {
    const order: string[] = [];
    const work = deferred();
    const coordinator = new ShutdownCoordinator(0);
    coordinator.register('work', 'consumer', () => order.push('consumer'));
    coordinator.register('messaging', 'jetstream', () =>
      order.push('jetstream'),
    );
    inBackground(work.promise.then(() => order.push('background')));

    const running = coordinator.run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['consumer']);
    work.resolve();
    await running;

    expect(order).toEqual(['consumer', 'background', 'jetstream']);
  });

  it('waits for what the work started in turn', async () => {
    const inner = deferred();
    const outer = deferred();
    let done = false;
    inBackground(outer.promise.then(() => inBackground(inner.promise)));

    const waiting = backgroundWorkDone().then(() => (done = true));
    outer.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(done).toBe(false);
    inner.resolve();
    await waiting;

    expect(done).toBe(true);
  });

  it('logs a rejection rather than throwing it', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    inBackground(Promise.reject(new Error('no answer')));
    await backgroundWorkDone();

    expect(error).toHaveBeenCalledWith('Background work failed: no answer!');
  });

  it('gives up at the cap, saying how much it cut off', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const stuck = deferred();
    inBackground(stuck.promise);

    await backgroundWorkDone(20);

    expect(warn).toHaveBeenCalledWith(
      '1 background task(s) still running after 20 ms; cut off',
    );
    stuck.resolve();
    await backgroundWorkDone();
  });
});
