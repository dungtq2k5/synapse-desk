import { status } from '@grpc/grpc-js';
import { withErrorDetails, withHttpStatus } from '@synapsedesk/core';
import { ForbiddenException } from '@nestjs/common';
import {
  clientSafeError,
  isGrpcError,
  withDetails,
} from './client-safe-message';

describe('client-safe errors: the edges', () => {
  const logger = () => ({ warn: jest.fn(), error: jest.fn() });

  it('**a gRPC error is an object with a known numeric status code**, and nothing else is', () => {
    expect(isGrpcError({ code: status.NOT_FOUND })).toBe(true);
    expect(isGrpcError({ code: 0 })).toBe(true);
    expect(isGrpcError({ code: 99 })).toBe(false);
    expect(isGrpcError({ code: '5' })).toBe(false);
    expect(isGrpcError({})).toBe(false);
    expect(isGrpcError(null)).toBe(false);
    expect(isGrpcError(5)).toBe(false);
  });

  it('**an HTTP error keeps the details it was given, and has none otherwise**', () => {
    const quiet = { isProduction: true, logger: logger() as never };

    expect(
      clientSafeError(
        withDetails(new ForbiddenException('No'), { a: 1 }),
        quiet,
      ),
    ).toEqual({
      statusCode: 403,
      message: 'No!',
      details: { a: 1 },
    });
    expect(clientSafeError(new ForbiddenException('No'), quiet)).toEqual({
      statusCode: 403,
      message: 'No!',
    });
  });

  it('**a refusal that gave no words says it was refused**', () => {
    const quiet = { isProduction: true, logger: logger() as never };

    expect(
      clientSafeError(
        Object.assign(new Error('3 INVALID_ARGUMENT: '), {
          code: status.INVALID_ARGUMENT,
          details: '',
        }),
        quiet,
      ),
    ).toEqual({ statusCode: 400, message: 'The request was refused!' });
  });

  it('**an unmapped gRPC status is a 500, logged naming the status, the operation and the details**', () => {
    const log = logger();

    expect(
      clientSafeError(
        { code: status.DATA_LOSS, details: 'disk gone' },
        { isProduction: true, logger: log as never, context: 'GET /x' },
      ),
    ).toEqual({ statusCode: 500, message: 'Internal server error!' });
    expect(log.error).toHaveBeenCalledWith(
      'Unmapped gRPC status 15 (DATA_LOSS) on GET /x: disk gone',
    );

    clientSafeError(
      { code: status.INTERNAL, message: 'only a message' },
      { isProduction: true, logger: log as never },
    );
    expect(log.error).toHaveBeenLastCalledWith(
      'Unmapped gRPC status 13 (INTERNAL) on a request: only a message',
    );
  });

  it('**an unhandled exception is a 500, logged with its stack**', () => {
    const log = logger();
    const boom = new Error('boom');

    clientSafeError(boom, {
      isProduction: true,
      logger: log as never,
      context: 'GET /x',
    });
    expect(log.error).toHaveBeenCalledWith(
      'Unhandled exception on GET /x',
      boom.stack,
    );

    clientSafeError('a string', { isProduction: true, logger: log as never });
    expect(log.error).toHaveBeenLastCalledWith(
      'Unhandled exception on a request',
      'a string',
    );
  });

  it('a transport failure warns naming the status and the operation', () => {
    const log = logger();

    clientSafeError(
      {
        code: status.UNAVAILABLE,
        details: 'connect ECONNREFUSED 10.0.0.9:50051',
      },
      {
        isProduction: true,
        logger: log as never,
        context: 'POST /y',
      },
    );

    expect(log.warn).toHaveBeenCalledWith(
      'UNAVAILABLE on POST /y; details withheld from the client: connect ECONNREFUSED 10.0.0.9:50051!',
    );
  });

  it('**an undefined error is not a gRPC error**', () => {
    expect(isGrpcError(undefined)).toBe(false);
  });

  it('**a marked service error carries its details, and no wait unless it named one**', () => {
    const marked = {
      code: status.FAILED_PRECONDITION,
      details: withHttpStatus(
        402,
        withErrorDetails('No seats left', { seats: 5 }),
      ),
    };
    const plain = {
      code: status.FAILED_PRECONDITION,
      details: withHttpStatus(402, 'No seats left'),
    };

    const withDetails = clientSafeError(marked, { isProduction: true });
    const without = clientSafeError(plain, { isProduction: true });

    expect(withDetails).toStrictEqual({
      statusCode: 402,
      message: 'No seats left!',
      details: { seats: 5 },
    });
    expect(without).toStrictEqual({
      statusCode: 402,
      message: 'No seats left!',
    });
  });

  it('**with no logger, an unmapped status and an unhandled error are still 500s**', () => {
    expect(
      clientSafeError(
        { code: status.DATA_LOSS, details: 'x' },
        { isProduction: true },
      ).statusCode,
    ).toBe(500);
    expect(
      clientSafeError(new Error('boom'), { isProduction: true }).statusCode,
    ).toBe(500);
  });
});
