import { Logger } from '@nestjs/common';
import type { JsMsg } from '@nats-io/jetstream';
import type { NatsConnection } from '@nats-io/transport-node';
import { PullConsumerRunner, UnprocessableMessage } from './jetstream-consumer';
import { MAX_DELIVER, RETRY_BACKOFF_MS } from './jetstream.config';

/** What a handler's outcome does to its message: ack, retry, or park. */
describe('PullConsumerRunner.handle', () => {
  const message = (deliveryCount: number) =>
    ({
      string: () => '{"n":1}',
      data: new Uint8Array(),
      info: { deliveryCount },
      ack: jest.fn(),
      nak: jest.fn(),
      term: jest.fn(),
    }) as unknown as JsMsg & {
      ack: jest.Mock;
      nak: jest.Mock;
      term: jest.Mock;
    };

  const runner = (handler: (payload: unknown) => Promise<void>) => {
    const instance = new PullConsumerRunner({
      connection: {} as NatsConnection,
      stream: 'S',
      durable: 'd',
      filterSubject: 'notification.inapp.create',
      handler,
    });
    // `park` republishes to the DLQ over a real connection; its own rows are
    // the DLQ stream's, so here only the decision to park is observed.
    const park = jest
      .spyOn(
        instance as unknown as { park: (m: JsMsg) => Promise<void> },
        'park',
      )
      .mockResolvedValue(undefined);
    const handle = (msg: JsMsg) =>
      (instance as unknown as { handle: (m: JsMsg) => Promise<void> }).handle(
        msg,
      );
    return { handle, park };
  };

  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('acks a message its handler finished, with the parsed payload', async () => {
    const handler = jest.fn().mockResolvedValue(undefined);
    const { handle, park } = runner(handler);
    const msg = message(1);

    await handle(msg);

    expect(handler).toHaveBeenCalledWith({ n: 1 });
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.nak).not.toHaveBeenCalled();
    expect(park).not.toHaveBeenCalled();
  });

  it('**retries a failure on the backoff while deliveries remain**, never acking it', async () => {
    const { handle, park } = runner(() =>
      Promise.reject(new Error('auth down')),
    );

    for (let delivery = 1; delivery < MAX_DELIVER; delivery++) {
      const msg = message(delivery);
      await handle(msg);

      expect(msg.nak).toHaveBeenCalledWith(RETRY_BACKOFF_MS[delivery - 1]);
      expect(msg.ack).not.toHaveBeenCalled();
    }
    expect(park).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('auth down'));
  });

  it('**parks the last failed delivery, logged as an error naming the subject**', async () => {
    const { handle, park } = runner(() =>
      Promise.reject(new Error('auth down')),
    );
    const msg = message(MAX_DELIVER);

    await handle(msg);

    expect(msg.nak).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(park).toHaveBeenCalledWith(msg);
    expect(error).toHaveBeenCalledWith(
      `Giving up on notification.inapp.create after ${MAX_DELIVER} deliveries: auth down!`,
    );
  });

  it('parks an unprocessable message at once, spending no retry', async () => {
    const { handle, park } = runner(() =>
      Promise.reject(new UnprocessableMessage('no tenant')),
    );
    const msg = message(1);

    await handle(msg);

    expect(msg.nak).not.toHaveBeenCalled();
    expect(park).toHaveBeenCalledWith(msg);
  });
});
