import { Logger } from '@nestjs/common';
import { ANSWER_LOST_MS, GENERATION_DEADLINE_MS } from '@synapsedesk/contracts';
import { AnswerClaimsService, WRITING_SECONDS } from './answer-claims.service';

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
      client: { set: down, del: down },
    } as never);

    await expect(claims.take('m1')).resolves.toBe(true);
    await expect(claims.keep('m1')).resolves.toBeUndefined();
    await expect(claims.release('m1')).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(3);
  });
});
