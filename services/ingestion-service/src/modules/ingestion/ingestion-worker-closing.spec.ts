import { EventEmitter } from 'node:events';
import { DelayedError, Job } from 'bullmq';
import { IngestionWorker } from './ingestion.worker';
import { IngestionJobData, IngestionProcessor } from './ingestion.processor';
import { QdrantService } from '../qdrant/qdrant.service';
import { INGESTION_OUTCOMES } from '../../common/configs/ingestion.config';
import { INGESTION_JOB_NAME } from '@synapsedesk/contracts';

/** A worker whose BullMQ half is an emitter, and a job that records its move. */
function harness(run: (signal: AbortSignal | undefined) => Promise<string>) {
  const bull = Object.assign(new EventEmitter(), {
    closing: undefined as Promise<void> | undefined,
  });
  const processor = {
    process: jest.fn((_data: unknown, _last: boolean, signal?: AbortSignal) =>
      run(signal),
    ),
  };
  const qdrant = { holdUnlessReady: jest.fn().mockResolvedValue(undefined) };
  const worker = new IngestionWorker(
    processor as unknown as IngestionProcessor,
    qdrant as unknown as QdrantService,
  );
  Object.defineProperty(worker, 'worker', { get: () => bull });
  const job = {
    name: INGESTION_JOB_NAME,
    data: {},
    attemptsMade: 0,
    opts: { attempts: 3 },
    moveToDelayed: jest.fn().mockResolvedValue(undefined),
  };

  return { worker, bull, job, processor };
}

describe('IngestionWorker, when the worker closes (known gap 79)', () => {
  it("1. **aborts the run's signal on BullMQ's `closing`**", async () => {
    let seen: AbortSignal | undefined;
    const { worker, bull, job } = harness((signal) => {
      seen = signal;
      bull.emit('closing', 'closing queue');
      return Promise.resolve(INGESTION_OUTCOMES.INDEXED);
    });

    await worker.process(job as unknown as Job<IngestionJobData>, 'token');

    expect(seen?.aborted).toBe(true);
    expect(bull.listenerCount('closing')).toBe(0);
  });

  it('2. **an interrupted run goes back to the queue without using an attempt**', async () => {
    const { worker, job } = harness(() =>
      Promise.resolve(INGESTION_OUTCOMES.INTERRUPTED),
    );

    await expect(
      worker.process(job as unknown as Job<IngestionJobData>, 'token'),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), 'token');
  });

  it('3. A run that starts while the worker is already closing starts aborted', async () => {
    let seen: AbortSignal | undefined;
    const { worker, bull, job } = harness((signal) => {
      seen = signal;
      return Promise.resolve(INGESTION_OUTCOMES.INDEXED);
    });
    bull.closing = Promise.resolve();

    await worker.process(job as unknown as Job<IngestionJobData>, 'token');

    expect(seen?.aborted).toBe(true);
  });
});
