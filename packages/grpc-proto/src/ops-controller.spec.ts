import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  GrpcHealthService,
  NOT_SERVING,
  SERVING,
} from '@synapsedesk/nest-common';
import { lastValueFrom, toArray } from 'rxjs';
import { READINESS_SERVICE } from './constants';
import { OpsGrpcController } from './ops-controller';

describe('OpsGrpcController', () => {
  const BUILD = {
    version: '1.2.3',
    sha: 'abc123',
    builtAt: '2026-12-11T00:00:00Z',
  };
  const controller = (ready: boolean) =>
    new OpsGrpcController(
      new GrpcHealthService([
        { name: 'postgres', check: () => Promise.resolve(ready) },
      ]),
      BUILD,
    );

  it('**answers liveness for the empty service name, and readiness for its own**', async () => {
    await expect(controller(false).check({ service: '' })).resolves.toEqual({
      status: SERVING,
    });
    // A check with no service field at all is the same liveness question.
    await expect(controller(false).check({} as never)).resolves.toEqual({
      status: SERVING,
    });
    await expect(
      controller(false).check({ service: READINESS_SERVICE }),
    ).resolves.toEqual({ status: NOT_SERVING });
    await expect(
      controller(true).check({ service: READINESS_SERVICE }),
    ).resolves.toEqual({ status: SERVING });
  });

  it('**refuses a service name it doesn’t serve**, NOT_FOUND naming it', () => {
    let error: unknown;
    try {
      void controller(true).check({ service: 'billing' });
    } catch (caught) {
      error = caught;
    }

    expect((error as RpcException).getError()).toEqual({
      code: status.NOT_FOUND,
      message: "Unknown health service 'billing'",
    });
  });

  it('Watch says NOT_SERVING once, then that it is unimplemented', async () => {
    const seen: unknown[] = [];
    const error = await lastValueFrom(
      controller(true).watch().pipe(toArray()),
    ).catch((caught: unknown) => caught);
    controller(true)
      .watch()
      .subscribe({ next: (value) => seen.push(value), error: () => undefined });

    expect(seen).toEqual([{ status: NOT_SERVING }]);
    expect((error as RpcException).getError()).toEqual({
      code: status.UNIMPLEMENTED,
      message: 'Watch is not supported; use Check',
    });
  });

  it('answers its build info as it is', () => {
    expect(controller(true).getVersion()).toEqual(BUILD);
  });
});
