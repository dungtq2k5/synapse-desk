import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { restoreData, restoreOrConflict, softDeleteData } from './soft-delete';

describe('softDeleteData and restoreData', () => {
  it('a soft delete stamps the moment and the actor', () => {
    const before = Date.now();
    const data = softDeleteData('u-actor');

    expect(data.deletedById).toBe('u-actor');
    expect(data.deletedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(data.deletedAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(Object.keys(data).sort()).toEqual(['deletedAt', 'deletedById']);
  });

  it('a restore clears both columns together', () => {
    expect(restoreData()).toEqual({ deletedAt: null, deletedById: null });
  });
});

describe('restoreOrConflict', () => {
  it('returns what the restore returns', async () => {
    await expect(
      restoreOrConflict(() => Promise.resolve('row'), 'taken'),
    ).resolves.toBe('row');
  });

  it('**answers a uniqueness violation as ALREADY_EXISTS with the message**', async () => {
    const error = await restoreOrConflict(
      () =>
        Promise.reject(Object.assign(new Error('unique'), { code: 'P2002' })),
      'That email is in use by another account',
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RpcException);
    expect((error as RpcException).getError()).toEqual({
      code: status.ALREADY_EXISTS,
      message: 'That email is in use by another account',
    });
  });

  it('passes any other failure through unchanged', async () => {
    const other = Object.assign(new Error('gone'), { code: 'P2025' });

    await expect(
      restoreOrConflict(() => Promise.reject(other), 'taken'),
    ).rejects.toBe(other);
  });
});
