import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  CONFLICT_CHECK_JOB_NAME,
  INGESTION_JOB_NAME,
} from '@synapsedesk/contracts';
import { INGESTION_OUTCOMES } from '../../common/configs/ingestion.config';
import { ConflictCheckWorker } from './conflict-check.worker';
import { IngestionWorker } from './ingestion.worker';

const bull = () => Object.assign(new EventEmitter(), { closing: undefined });
afterEach(() => jest.restoreAllMocks());

describe('IngestionWorker: the last attempt, and other jobs', () => {
  const build = () => {
    const processor = {
      process: jest.fn().mockResolvedValue(INGESTION_OUTCOMES.INDEXED),
    };
    const qdrant = { holdUnlessReady: jest.fn().mockResolvedValue(undefined) };
    const worker = new IngestionWorker(processor as never, qdrant as never);
    Object.defineProperty(worker, 'worker', { get: bull });
    return { worker, processor, qdrant };
  };
  const job = (attemptsMade: number, attempts?: number) =>
    ({
      name: INGESTION_JOB_NAME,
      data: { documentId: 'doc-1' },
      attemptsMade,
      opts: { attempts },
    }) as unknown as Job;

  it.each([
    [0, 3, false],
    [1, 3, false],
    [2, 3, true],
    [3, 3, true],
    [0, undefined, true],
  ])(
    '**after %i of %s attempts, the last-attempt flag is %s**',
    async (made, attempts, last) => {
      const { worker, processor } = build();

      await worker.process(job(made, attempts), 'tok');

      expect(processor.process).toHaveBeenCalledWith(
        { documentId: 'doc-1' },
        last,
        expect.any(AbortSignal),
      );
    },
  );

  it('**holds the job while the vector store isn’t ready, with its lock token**', async () => {
    const { worker, qdrant } = build();
    const held = job(0, 3);

    await worker.process(held, 'tok');

    expect(qdrant.holdUnlessReady).toHaveBeenCalledWith(held, 'tok');
  });

  it('**ignores another job on its queue**, warned', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const { worker, processor, qdrant } = build();

    await worker.process({ ...job(0, 3), name: 'other' } as unknown as Job);

    expect(processor.process).not.toHaveBeenCalled();
    expect(qdrant.holdUnlessReady).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "Ignoring unknown job 'other' on this queue",
    );
  });
});

describe('ConflictCheckWorker: other jobs, and other failures', () => {
  const build = (check: jest.Mock) => {
    const qdrant = { holdUnlessReady: jest.fn().mockResolvedValue(undefined) };
    const worker = new ConflictCheckWorker({ check } as never, qdrant as never);
    Object.defineProperty(worker, 'worker', { get: bull });
    return { worker, qdrant };
  };
  const job = (name = CONFLICT_CHECK_JOB_NAME) =>
    ({
      name,
      data: { documentId: 'doc-1' },
      moveToDelayed: jest.fn(),
    }) as unknown as Job;

  it('**checks the job’s document after the readiness hold**', async () => {
    const check = jest.fn().mockResolvedValue(undefined);
    const { worker, qdrant } = build(check);
    const checked = job();

    await worker.process(checked, 'tok');

    expect(qdrant.holdUnlessReady).toHaveBeenCalledWith(checked, 'tok');
    expect(check).toHaveBeenCalledWith('doc-1', expect.any(AbortSignal));
  });

  it('**ignores another job on its queue**, warned', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const check = jest.fn();

    await build(check).worker.process(job('other'));

    expect(check).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "Ignoring unknown job 'other' on this queue",
    );
  });

  it('**a failure that is not an interruption fails the job as it is**', async () => {
    const failure = new Error('rag down');
    const failing = job();

    await expect(
      build(jest.fn().mockRejectedValue(failure)).worker.process(failing),
    ).rejects.toBe(failure);
    expect(
      (failing as unknown as { moveToDelayed: jest.Mock }).moveToDelayed,
    ).not.toHaveBeenCalled();
  });
});
