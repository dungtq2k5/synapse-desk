import { Logger } from '@nestjs/common';
import { formatErrorMsg } from '../utils/format-error';

/** Most that work started with {@link inBackground} may run on at shutdown. */
export const BACKGROUND_CAP_MS = 15_000;

const logger = new Logger('Background');
const running = new Set<Promise<void>>();

/**
 * Starts work the caller doesn't wait for, and holds the shutdown for it: the
 * process ends as soon as its hooks return, so a bare `void` promise is cut
 * off. A rejection is logged, never thrown.
 *
 * @example inBackground(this.ai.summarize(ticket.id))
 */
export function inBackground(work: Promise<unknown>): void {
  const settled: Promise<void> = work
    .then(
      () => undefined,
      (error: unknown) =>
        logger.error(`Background work failed: ${formatErrorMsg(error)}`),
    )
    .finally(() => running.delete(settled));
  running.add(settled);
}

/**
 * Resolves once nothing started with {@link inBackground} is running, what it
 * started in turn included, or after `capMs`, warning how much is cut off.
 */
export async function backgroundWorkDone(
  capMs: number = BACKGROUND_CAP_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let capped = false;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      capped = true;
      resolve();
    }, capMs);
  });
  while (running.size > 0 && !capped) {
    await Promise.race([Promise.all(running), cap]);
  }
  clearTimeout(timer);
  if (running.size > 0) {
    logger.warn(
      `${running.size} background task(s) still running after ${capMs} ms; cut off`,
    );
  }
}
