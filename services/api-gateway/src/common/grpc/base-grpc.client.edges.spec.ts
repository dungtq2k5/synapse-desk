import { GatewayTimeoutException, Logger } from '@nestjs/common';
import type { Metadata } from '@grpc/grpc-js';
import { NEVER, Observable, of, throwError } from 'rxjs';
import { unpackCallerContext } from '@synapsedesk/grpc-proto';
import { BaseGrpcClient, grpcCodeOf } from './base-grpc.client';

class TicketClient extends BaseGrpcClient {
  protected readonly serviceName = 'ticket-service' as never;
  send<T>(invoke: (metadata: Metadata) => Observable<T>, deadline?: number) {
    return this.call(
      invoke,
      { sub: 'u-1', organizationId: 'org-1' } as never,
      deadline,
    );
  }
}

describe('BaseGrpcClient.call', () => {
  const observe = jest.fn();
  beforeAll(() => BaseGrpcClient.useMetrics({ observe }));
  afterEach(() => {
    observe.mockReset();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('**sends the caller in the metadata, answers, and times it as OK for its peer**', async () => {
    let sent: Metadata | undefined;

    await expect(
      new TicketClient().send((metadata) => {
        sent = metadata;
        return of('answer');
      }),
    ).resolves.toBe('answer');

    expect(unpackCallerContext(sent)).toMatchObject({
      sub: 'u-1',
      organizationId: 'org-1',
    });
    expect(observe).toHaveBeenCalledWith(
      { peer: 'ticket-service', code: 'OK' },
      expect.any(Number),
    );
    const seconds = observe.mock.calls[0][1] as number;
    expect(seconds).toBeGreaterThanOrEqual(0);
    expect(seconds).toBeLessThan(5);
  });

  it('**a failure keeps its gRPC code in the timing, and is rethrown as it came**', async () => {
    const failure = Object.assign(new Error('gone'), { code: 5 });

    await expect(
      new TicketClient().send(() => throwError(() => failure)),
    ).rejects.toBe(failure);
    expect(observe).toHaveBeenCalledWith(
      { peer: 'ticket-service', code: 'NOT_FOUND' },
      expect.any(Number),
    );
  });

  it('**a call past its deadline is a 504 naming the peer**, timed as DEADLINE_EXCEEDED', async () => {
    jest.useFakeTimers();
    const pending = new TicketClient()
      .send(() => NEVER, 1000)
      .catch((error: unknown) => error);

    await jest.advanceTimersByTimeAsync(1000);

    const error = await pending;
    expect(error).toBeInstanceOf(GatewayTimeoutException);
    expect((error as Error).message).toBe(
      'ticket-service did not respond in time',
    );
    expect(observe).toHaveBeenCalledWith(
      { peer: 'ticket-service', code: 'DEADLINE_EXCEEDED' },
      expect.any(Number),
    );
  });

  it('an error with no gRPC status is labeled UNKNOWN, naming its type and code', () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});

    expect(
      grpcCodeOf(Object.assign(new TypeError('x'), { code: 'ECONNRESET' })),
    ).toBe('UNKNOWN');
    expect(error).toHaveBeenCalledWith(
      'A gRPC call failed with TypeError (code "ECONNRESET"), which carries no gRPC status; labeled UNKNOWN',
    );
    grpcCodeOf(null);
    expect(error).toHaveBeenLastCalledWith(
      'A gRPC call failed with object, which carries no gRPC status; labeled UNKNOWN',
    );
  });

  it('a status-less failure is logged under BaseGrpcClient', () => {
    const contexts: unknown[] = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation(function (this: {
      context?: string;
    }) {
      contexts.push(this.context);
    });

    grpcCodeOf(new Error('no status'));

    expect(contexts).toEqual(['BaseGrpcClient']);
  });
});
