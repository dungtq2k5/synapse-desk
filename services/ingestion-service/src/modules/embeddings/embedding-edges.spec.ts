import { Logger } from '@nestjs/common';
import { isTimeout, RateLimited } from './embedding.contract';
import {
  OfflineEmbeddingClient,
  offlineVector,
} from './offline-embedding.client';

describe('a timed-out embedding call', () => {
  it.each([
    ['a TimeoutError', { name: 'TimeoutError' }],
    ['an AbortError', { name: 'AbortError' }],
    ['"timed out" in the message', new Error('request Timed Out')],
    ['"timeout" in the message', new Error('timeout')],
    ['"time out" in the message', new Error('time out')],
    ['"aborted" in the message', new Error('This operation was aborted')],
  ])('**is %s**', (_case, error) => {
    expect(isTimeout(error)).toBe(true);
  });

  it.each([
    ['any other error', new Error('quota exceeded')],
    ['a name that only contains the word', { name: 'NotATimeoutError' }],
    ['a message that is not text', { message: 42 }],
    ['null', null],
    ['undefined', undefined],
  ])('is not %s', (_case, error) => {
    expect(isTimeout(error)).toBe(false);
  });

  it('a rate limit says how long to wait', () => {
    const limited = new RateLimited(1500, 'cause');

    expect(limited.message).toBe(
      'The embedding provider is rate limited; retry in 1500 ms',
    );
    expect(limited.name).toBe('RateLimited');
    expect(limited.waitMs).toBe(1500);
    expect(limited.cause).toBe('cause');
  });
});

describe('the offline embedding client', () => {
  afterEach(() => jest.restoreAllMocks());

  it('**warns that it is on**', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});

    new OfflineEmbeddingClient();

    expect(warn).toHaveBeenCalledWith(
      'INGESTION_OFFLINE_MODEL is set: embedding with the model-free client',
    );
  });

  it('**charges the chunks’ counted tokens**, one vector per text', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const client = new OfflineEmbeddingClient();

    const result = await client.embedBatch([
      { text: 'abcdefgh', tokenCount: 30 },
      { text: 'a', tokenCount: 16 },
      { text: 'abcdefghij', tokenCount: 20 },
    ]);

    expect(result.promptTokens).toBe(66);
    expect(result.vectors).toEqual(
      ['abcdefgh', 'a', 'abcdefghij'].map(offlineVector),
    );
  });

  it('a text with no words is still a unit vector', () => {
    const vector = offlineVector('!!!');

    expect(vector[0]).toBeCloseTo(1);
    expect(vector.slice(1).every((value) => value === 0)).toBe(true);
  });
});
