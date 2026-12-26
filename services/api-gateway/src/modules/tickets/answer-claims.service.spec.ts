import { Logger } from '@nestjs/common';
import { ANSWER_LOST_MS, GENERATION_DEADLINE_MS } from '@synapsedesk/contracts';
import {
  AnswerClaimsService,
  STORED_SECONDS,
  WRITING_SECONDS,
} from './answer-claims.service';

describe('AnswerClaimsService', () => {
  afterEach(() => jest.restoreAllMocks());

  it('**an answer counts as lost only once no claim or generation can still hold it**', () => {
    expect(ANSWER_LOST_MS).toBeGreaterThan(2 * WRITING_SECONDS * 1000);
    expect(ANSWER_LOST_MS).toBeGreaterThan(GENERATION_DEADLINE_MS);
  });

  it('**with Redis down, the assistant is still asked**, and it is logged', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const down = () => Promise.reject(new Error('down'));
    const claims = new AnswerClaimsService({
      client: { set: down, del: down, exists: down, expire: down },
    } as never);

    await expect(claims.take('m1')).resolves.toBe(true);
    await expect(claims.keep('m1')).resolves.toBeUndefined();
    await expect(claims.release('m1')).resolves.toBeUndefined();
    await expect(claims.renew('m1')).resolves.toBeUndefined();
    await expect(claims.held('m1')).resolves.toBe(false);
    expect(error).toHaveBeenCalledTimes(5);
    for (const [line] of error.mock.calls) expect(line).toContain('m1');
  });

  /** The five commands a claim uses, on keys with an expiry. */
  const fakeRedis = () => {
    const left = new Map<string, number>();
    const client = {
      set: (key: string, _value: string, _ex: 'EX', ttl: number, nx?: 'NX') => {
        if (nx === 'NX' && left.has(key)) return Promise.resolve(null);
        left.set(key, ttl);
        return Promise.resolve('OK');
      },
      exists: (key: string) => Promise.resolve(left.has(key) ? 1 : 0),
      expire: (key: string, ttl: number, only?: 'GT') => {
        const now = left.get(key);
        if (now === undefined || (only === 'GT' && ttl <= now)) {
          return Promise.resolve(0);
        }
        left.set(key, ttl);
        return Promise.resolve(1);
      },
      del: (key: string) => Promise.resolve(left.delete(key) ? 1 : 0),
    };
    return { left, claims: new AnswerClaimsService({ client } as never) };
  };

  it('**one answer at a time for a message**, and another once it’s given back', async () => {
    const { claims } = fakeRedis();

    await expect(claims.held('m1')).resolves.toBe(false);
    await expect(claims.take('m1')).resolves.toBe(true);
    await expect(claims.take('m1')).resolves.toBe(false);
    await expect(claims.held('m1')).resolves.toBe(true);
    await expect(claims.take('m2')).resolves.toBe(true);

    await claims.release('m1');
    await expect(claims.take('m1')).resolves.toBe(true);
  });

  it('**renewing gives an answer being written its time again**, and never cuts a stored one short', async () => {
    const { left, claims } = fakeRedis();
    const seconds = () => left.get('answer-claim:m1');

    await claims.take('m1', 5);
    expect(seconds()).toBe(5);
    await claims.renew('m1');
    expect(seconds()).toBe(WRITING_SECONDS);

    await claims.keep('m1');
    expect(seconds()).toBe(STORED_SECONDS);
    expect(STORED_SECONDS).toBe(3600);
    await claims.renew('m1');
    expect(seconds()).toBe(STORED_SECONDS);

    await claims.release('m1');
    await claims.renew('m1');
    await expect(claims.held('m1')).resolves.toBe(false);
  });
});
