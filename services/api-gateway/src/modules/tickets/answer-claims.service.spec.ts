import { Logger } from '@nestjs/common';
import { AnswerClaimsService } from './answer-claims.service';

describe('AnswerClaimsService', () => {
  afterEach(() => jest.restoreAllMocks());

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
