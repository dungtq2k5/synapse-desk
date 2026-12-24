import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { SCHEDULED_JOBS } from '@synapsedesk/contracts';
import type { JobRunRecorder } from '@synapsedesk/nest-common';
import type { WebhookRetentionJob } from '../webhooks/webhook-retention.job';
import { SchedulerProcessor } from './scheduler.processor';

describe('SchedulerProcessor', () => {
  const run = jest.fn().mockResolvedValue(undefined);
  const track = jest.fn((_name: string, work: () => Promise<void>) => work());
  const processor = new SchedulerProcessor(
    { run } as unknown as WebhookRetentionJob,
    { track } as unknown as JobRunRecorder,
  );

  it('**runs webhook retention under its own run record**', async () => {
    await processor.process({ name: SCHEDULED_JOBS.WEBHOOK_RETENTION } as Job);

    expect(track).toHaveBeenCalledWith(
      SCHEDULED_JOBS.WEBHOOK_RETENTION,
      expect.any(Function),
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('**refuses a job it does not know**, naming it, and logs it', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    await expect(processor.process({ name: 'mystery' } as Job)).rejects.toThrow(
      "Unknown scheduled job 'mystery'",
    );
    expect(error).toHaveBeenCalledWith("Unknown scheduled job 'mystery'");
    error.mockRestore();
  });
});
