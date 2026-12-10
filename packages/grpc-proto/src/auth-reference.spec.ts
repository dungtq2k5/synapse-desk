import { Logger } from '@nestjs/common';
import { assertResolves } from './auth-reference';

/** A wire error: an Error carrying a gRPC status code. */
const grpcError = (code: number) => Object.assign(new Error('peer'), { code });

describe('assertResolves', () => {
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it("**an id auth doesn't know is the caller's mistake**; anything else is auth being down", async () => {
    await expect(
      assertResolves(
        () => Promise.reject(grpcError(5)),
        'No such department',
        'a department',
      ),
    ).rejects.toMatchObject({
      error: { code: 3, message: 'No such department' },
    });
    await expect(
      assertResolves(
        () => Promise.reject(grpcError(14)),
        'No such department',
        'a department',
      ),
    ).rejects.toMatchObject({ error: expect.objectContaining({ code: 14 }) });
    await expect(
      assertResolves(
        () => Promise.resolve(),
        'No such department',
        'a department',
      ),
    ).resolves.toBeUndefined();
  });
});
