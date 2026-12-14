import { EventEmitter } from 'node:events';
import type { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { formatErrorMsg } from './format-error';
import { logRedisErrors } from './redis-errors';

describe('logRedisErrors', () => {
  it("**logs the client's `error` event with its message**, and hands the client back", () => {
    const client = new EventEmitter();
    const error = jest.fn();

    const returned = logRedisErrors(
      client as unknown as Redis,
      {
        error,
      } as unknown as Logger,
    );
    client.emit('error', new Error('ECONNREFUSED 127.0.0.1:6379'));

    expect(returned).toBe(client);
    expect(error).toHaveBeenCalledWith(
      `Redis client error: ${formatErrorMsg(new Error('ECONNREFUSED 127.0.0.1:6379'))}`,
    );
  });
});
