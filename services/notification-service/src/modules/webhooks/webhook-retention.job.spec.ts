import { WEBHOOK_RETENTION_DAYS } from '@synapsedesk/nest-common';
import type { PrismaService } from '../prisma/prisma.service';
import { WebhookRetentionJob } from './webhook-retention.job';

describe('WebhookRetentionJob', () => {
  afterEach(() => jest.useRealTimers());

  it('**deletes delivery rows older than the retention window**, across tenants', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-11T00:00:00Z') });
    const deleteMany = jest.fn().mockResolvedValue({ count: 3 });
    const unscoped = jest.fn(() => ({ webhookDelivery: { deleteMany } }));
    const job = new WebhookRetentionJob({
      unscoped,
    } as unknown as PrismaService);

    await job.run();

    expect(unscoped).toHaveBeenCalledWith('cross-tenant job');
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        createdAt: {
          lt: new Date(
            Date.parse('2026-12-11T00:00:00Z') -
              WEBHOOK_RETENTION_DAYS * 24 * 60 * 60 * 1000,
          ),
        },
      },
    });
  });
});
