import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { withHttpStatus } from '@synapsedesk/core';
import { isAtCap, isDraftRefusal } from './refusal';

/** Each test reads a gRPC error, or one already wrapped as an RpcException. */
describe('reading rag-service’s refusals', () => {
  const grpc = (
    code: number,
    httpStatus: number,
    field: 'details' | 'message' = 'details',
  ) => ({
    code,
    [field]: withHttpStatus(httpStatus, 'no'),
  });

  it('**a refusal is FAILED_PRECONDITION carrying 422**, from details or message, raw or wrapped', () => {
    expect(isDraftRefusal(grpc(status.FAILED_PRECONDITION, 422))).toBe(true);
    expect(
      isDraftRefusal(grpc(status.FAILED_PRECONDITION, 422, 'message')),
    ).toBe(true);
    expect(
      isDraftRefusal(new RpcException(grpc(status.FAILED_PRECONDITION, 422))),
    ).toBe(true);
  });

  it('**422 under another code is not a refusal**, nor FAILED_PRECONDITION without it', () => {
    expect(isDraftRefusal(grpc(status.PERMISSION_DENIED, 422))).toBe(false);
    expect(isDraftRefusal(grpc(status.FAILED_PRECONDITION, 402))).toBe(false);
    expect(isDraftRefusal({ code: status.FAILED_PRECONDITION })).toBe(false);
  });

  it('**at the cap is PERMISSION_DENIED carrying 402**, raw or wrapped', () => {
    expect(isAtCap(grpc(status.PERMISSION_DENIED, 402))).toBe(true);
    expect(isAtCap(grpc(status.PERMISSION_DENIED, 402, 'message'))).toBe(true);
    expect(isAtCap(new RpcException(grpc(status.PERMISSION_DENIED, 402)))).toBe(
      true,
    );
    expect(isAtCap(grpc(status.FAILED_PRECONDITION, 402))).toBe(false);
    expect(isAtCap(grpc(status.PERMISSION_DENIED, 403))).toBe(false);
    expect(isAtCap({ code: status.PERMISSION_DENIED })).toBe(false);
  });

  it('a wrapped plain sentence, or no error at all, is neither', () => {
    const sentence = new RpcException(withHttpStatus(422, 'no'));

    expect(isDraftRefusal(sentence)).toBe(false);
    expect(isAtCap(sentence)).toBe(false);
    expect(isDraftRefusal(null)).toBe(false);
    expect(isAtCap(undefined)).toBe(false);
  });
});
