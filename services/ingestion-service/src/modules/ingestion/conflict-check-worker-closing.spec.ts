import { EventEmitter } from 'node:events';
import { DelayedError, Job } from 'bullmq';
import { CONFLICT_CHECK_JOB_NAME } from '@synapsedesk/contracts';
import { ConflictCheckWorker } from './conflict-check.worker';
import {
  ConflictCheckInterrupted,
  ConflictCheckService,
} from './conflict-check.service';
import type { ConflictCheckJobData } from './conflict-check-queue.service';
import { QdrantService } from '../qdrant/qdrant.service';

/** A worker whose BullMQ half is an emitter, and a job that records its move. */
function harness(check: (signal: AbortSignal | undefined) => Promise<boolean>) {
  const bull = Object.assign(new EventEmitter(), {
    closing: undefined as Promise<void> | undefined,
  });
  const conflicts = {
    check: jest.fn((_documentId: string, signal?: AbortSignal) =>
      check(signal),
    ),
  };
  const qdrant = { holdUnlessReady: jest.fn().mockResolvedValue(undefined) };
  const worker = new ConflictCheckWorker(
    conflicts as unknown as ConflictCheckService,
    qdrant as unknown as QdrantService,
  );
  Object.defineProperty(worker, 'worker', { get: () => bull });
  const job = {
    name: CONFLICT_CHECK_JOB_NAME,
    data: { documentId: 'doc-1' },
    moveToDelayed: jest.fn().mockResolvedValue(undefined),
  } as unknown as Job<ConflictCheckJobData> & {
    moveToDelayed: jest.Mock;
  };

  return { worker, bull, job };
}

describe('ConflictCheckWorker, when the worker closes (known gap 79)', () => {
  it("1. **hands the check a signal aborted on BullMQ's `closing`**", async () => {
    let seen: AbortSignal | undefined;
    const { worker, bull, job } = harness((signal) => {
      seen = signal;
      bull.emit('closing', 'closing queue');
      return Promise.resolve(true);
    });

    await worker.process(job, 'token');

    expect(seen?.aborted).toBe(true);
    expect(bull.listenerCount('closing')).toBe(0);
  });

  it('2. **an interrupted check goes back to the queue without using its attempt**', async () => {
    const { worker, job } = harness(() =>
      Promise.reject(new ConflictCheckInterrupted('doc-1')),
    );

    await expect(worker.process(job, 'token')).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
  });

  it('3. Any other failure is rethrown as it was', async () => {
    const { worker, job } = harness(() =>
      Promise.reject(new Error('qdrant is down')),
    );

    await expect(worker.process(job, 'token')).rejects.toThrow(
      'qdrant is down',
    );
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });
});
