import { Logger } from '@nestjs/common';
import { WebhookDeliveryProcessor } from './webhook-delivery.processor';

describe('a queued webhook delivery', () => {
  const setup = (delivery: unknown) => {
    const send = jest.fn();
    const prisma = {
      unscoped: () => ({
        webhookDelivery: { findUnique: jest.fn().mockResolvedValue(delivery) },
      }),
    };
    const processor = new WebhookDeliveryProcessor(
      prisma as never,
      { send } as never,
      {} as never,
    );
    const run = () =>
      processor.process({ data: { deliveryId: 'd-1' } } as never);
    return { run, send };
  };

  afterEach(() => jest.restoreAllMocks());

  it('**with a status this version does not know is logged by id and value, not sent or retried**', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const { run, send } = setup({ id: 'd-1', status: 'PAUSED' });

    // Resolved, not rejected: a rejection is what BullMQ retries.
    await expect(run()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      'Webhook delivery d-1 not sent: this version doesn\'t know its status "PAUSED"',
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['gone', null],
    ['already settled', { id: 'd-1', status: 'DELIVERED' }],
  ])('that is %s is no work', async (_, delivery) => {
    const { run, send } = setup(delivery);

    await expect(run()).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});
