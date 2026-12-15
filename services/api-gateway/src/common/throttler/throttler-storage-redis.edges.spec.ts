import { Logger } from '@nestjs/common';
import { ThrottlerStorageRedisService } from './throttler-storage-redis.service';

describe('ThrottlerStorageRedisService: what Redis answers', () => {
  const storageAnswering = (answer: unknown) => {
    const service = new ThrottlerStorageRedisService('redis://localhost:6379', {
      lazyConnect: true,
    });
    jest.spyOn(service.redis, 'call').mockResolvedValue(answer);
    return service;
  };
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['five numbers', [1, 2, 0, 0, 9], '1,2,0,0,9'],
    ['a bare number', 5, '5'],
  ])('**%s is refused, naming what came**', async (_, answer, shown) => {
    const service = storageAnswering(answer);

    await expect(
      service.increment('k', 60_000, 10, 60_000, 'short'),
    ).rejects.toThrow(
      new TypeError(`Expected four numbers from Redis, got ${shown}`),
    );
    service.close();
  });

  it('**its client’s errors are logged under ThrottlerStorage**', () => {
    const contexts: unknown[] = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation(function (this: {
      context?: string;
    }) {
      contexts.push(this.context);
    });
    const service = new ThrottlerStorageRedisService('redis://localhost:6379', {
      lazyConnect: true,
    });

    (
      service.redis as unknown as {
        silentEmit: (event: string, error: Error) => void;
      }
    ).silentEmit('error', new Error('Command timed out'));

    expect(contexts).toEqual(['ThrottlerStorage']);
    service.close();
  });
});
