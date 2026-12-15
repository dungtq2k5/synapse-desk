import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import type { ScopedTransaction } from '../prisma/prisma.service';
import {
  InboundEmailAlreadyProcessed,
  recordInboundEmail,
  refuseRedelivery,
  withInboundDedup,
} from './inbound-dedup';

/** One inbound email is one ticket or message, however often it is delivered. */
describe('inbound email de-duplication', () => {
  const ALREADY = {
    code: status.ALREADY_EXISTS,
    message: 'This inbound email has already been processed',
  };
  const db = (
    found: object | null,
    create: () => Promise<unknown> = () => Promise.resolve({}),
  ) => {
    const findUnique = jest.fn().mockResolvedValue(found);
    const createFn = jest.fn(create);
    return {
      tx: {
        inboundEmail: { findUnique, create: createFn },
      } as unknown as ScopedTransaction,
      findUnique,
      create: createFn,
    };
  };

  it('**records the message id for its tenant and ticket**', async () => {
    const { tx, create } = db(null);

    await recordInboundEmail(tx, 'o1', '<m@x>', 't1');

    expect(create).toHaveBeenCalledWith({
      data: { organizationId: 'o1', messageId: '<m@x>', ticketId: 't1' },
    });
  });

  it('**reads a duplicate id as already processed**, and lets any other failure through', async () => {
    const duplicate = db(null, () =>
      Promise.reject(Object.assign(new Error('dup'), { code: 'P2002' })),
    );
    await expect(
      recordInboundEmail(duplicate.tx, 'o1', '<m@x>', null),
    ).rejects.toEqual(
      expect.objectContaining({
        constructor: InboundEmailAlreadyProcessed,
        message: 'This inbound email has already been processed',
      }),
    );

    const down = db(null, () => Promise.reject(new Error('connection lost')));
    await expect(
      recordInboundEmail(down.tx, 'o1', '<m@x>', null),
    ).rejects.toThrow('connection lost');
  });

  it('**refuses a redelivery it has seen, for that tenant**', async () => {
    const { tx, findUnique } = db({ id: 'e1' });

    await expect(refuseRedelivery(tx, 'o1', '<m@x>')).rejects.toMatchObject({
      error: ALREADY,
    });
    expect(findUnique).toHaveBeenCalledWith({
      where: {
        organizationId_messageId: { organizationId: 'o1', messageId: '<m@x>' },
      },
      select: { id: true },
    });
  });

  it('lets a first delivery through, and asks nothing without a message id', async () => {
    const first = db(null);
    await expect(
      refuseRedelivery(first.tx, 'o1', '<m@x>'),
    ).resolves.toBeUndefined();

    const none = db({ id: 'e1' });
    await expect(
      refuseRedelivery(none.tx, 'o1', undefined),
    ).resolves.toBeUndefined();
    expect(none.findUnique).not.toHaveBeenCalled();
  });

  it('**answers ALREADY_EXISTS for a write that met a processed email**, and passes the rest', async () => {
    await expect(withInboundDedup(() => Promise.resolve('ok'))).resolves.toBe(
      'ok',
    );

    const caught = await withInboundDedup(() =>
      Promise.reject(new InboundEmailAlreadyProcessed()),
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(RpcException);
    expect((caught as RpcException).getError()).toEqual(ALREADY);

    await expect(
      withInboundDedup(() => Promise.reject(new Error('other'))),
    ).rejects.toThrow('other');
  });
});
