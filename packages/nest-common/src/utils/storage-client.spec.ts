import { SupersededReason } from '@synapsedesk/contracts';
import { emitObjectSuperseded, storageClientError } from './storage-client';

describe('emitObjectSuperseded', () => {
  const logger = { error: jest.fn() };
  const nats = () => ({ emit: jest.fn(() => ({ subscribe: jest.fn() })) });

  afterEach(() => logger.error.mockReset());

  it('publishes a storage path', () => {
    const client = nats();

    emitObjectSuperseded(
      client as never,
      logger,
      'organizations/o/avatars/u/a.png',
      SupersededReason.REPLACED,
    );

    expect(client.emit).toHaveBeenCalledTimes(1);
  });

  it('**refuses anything that is not a storage path**, logged, and skips an empty one', () => {
    const client = nats();

    emitObjectSuperseded(
      client as never,
      logger,
      'https://cdn.example.com/a.png',
      SupersededReason.REPLACED,
    );
    emitObjectSuperseded(
      client as never,
      logger,
      null,
      SupersededReason.REPLACED,
    );

    expect(client.emit).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('storageClientError', () => {
  it("passes the caller's codes through and reads anything else as storage being down", () => {
    expect(
      storageClientError({ code: 5, details: 'gone' }).getError(),
    ).toMatchObject({
      code: 5,
    });
    expect(
      storageClientError({ code: 3, details: 'bad path' }).getError(),
    ).toMatchObject({ code: 3 });
    // Presigned, never uploaded: the caller's to fix, not storage being down.
    expect(
      storageClientError({
        code: 9,
        details: 'No object was uploaded to that path',
      }).getError(),
    ).toMatchObject({ code: 9 });
    expect(storageClientError({ code: 13 }).getError()).toMatchObject({
      code: 14,
    });
  });
});
