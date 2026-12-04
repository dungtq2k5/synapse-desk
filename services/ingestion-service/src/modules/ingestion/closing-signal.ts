import type { Worker } from 'bullmq';

/**
 * An `AbortSignal` aborted once this worker begins closing. BullMQ emits
 * `closing` at the start of `close()`, before it waits for the current jobs,
 * so a job reading the signal stops at its next safe point instead of running
 * into the forced close. Already aborted if the worker is closing.
 *
 * @example
 * const closing = closingSignal(this.worker);
 * try { await run(closing.signal); } finally { closing.release(); }
 */
export function closingSignal(worker: Worker): {
  signal: AbortSignal;
  release: () => void;
} {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (worker.closing) abort();
  worker.on('closing', abort);

  return {
    signal: controller.signal,
    release: () => worker.off('closing', abort),
  };
}
