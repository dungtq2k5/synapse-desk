import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { cursorPredicate, decodeCursor, encodeCursor } from './feed.cursor';

describe('the feed cursor', () => {
  const position = {
    createdAt: new Date('2026-12-01T10:00:00.123Z'),
    id: 'n-42',
  };

  it('**round-trips the position it encodes**, as opaque base64url', () => {
    const cursor = encodeCursor(position);

    expect(cursor).toMatch(/^[\w-]+$/);
    expect(decodeCursor(cursor)).toEqual(position);
  });

  it('reads no cursor as the first page', () => {
    expect(decodeCursor(undefined)).toBeNull();
    expect(decodeCursor('')).toBeNull();
  });

  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');

  it.each([
    ['not base64 JSON', 'not-a-cursor'],
    ['JSON null', encode(null)],
    ['a bare string', encode('n-42')],
    ['a missing id', encode({ t: '2026-12-01T10:00:00Z' })],
    ['a numeric time', encode({ t: 1, i: 'n-42' })],
    ['a time that is not a date', encode({ t: 'soon', i: 'n-42' })],
  ])(
    '**refuses %s**, INVALID_ARGUMENT naming it as not issued here',
    (_, value) => {
      let refusal: unknown;
      try {
        decodeCursor(value);
      } catch (error) {
        refusal = error;
      }

      expect(refusal).toBeInstanceOf(RpcException);
      expect((refusal as RpcException).getError()).toEqual({
        code: status.INVALID_ARGUMENT,
        message: 'The cursor is not one this feed issued',
      });
    },
  );

  it('**continues strictly after the position**, ties broken by id', () => {
    expect(cursorPredicate(position)).toEqual({
      OR: [
        { createdAt: { lt: position.createdAt } },
        { createdAt: position.createdAt, id: { lt: 'n-42' } },
      ],
    });
  });
});
