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

  it('**with a status this version does not know fails, naming the row and the value**', async () => {
    const { run, send } = setup({ id: 'd-1', status: 'PAUSED' });

    await expect(run()).rejects.toThrow(
      "Unknown webhook delivery d-1 status 'PAUSED'",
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
