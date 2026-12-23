import type { Metadata } from '@grpc/grpc-js';
import type { RequestContext } from '@synapsedesk/contracts';
import type { GrpcPeer } from '@synapsedesk/grpc-proto';
import type { Observable } from 'rxjs';
import { BaseGrpcClient } from '../../grpc/base-grpc.client';

/**
 * How a loader calls a peer: with the shared deadline, the caller's metadata
 * and the latency metric every client has. A loader is a function, so it can't
 * extend `BaseGrpcClient` itself.
 *
 * @example
 * const auth = new LoaderGrpcClient('auth-service');
 * await auth.ask((metadata) => users.listUsersByIds(request, metadata), context());
 */
export class LoaderGrpcClient extends BaseGrpcClient {
  constructor(protected readonly serviceName: GrpcPeer) {
    super();
  }

  ask<T>(
    invoke: (metadata: Metadata) => Observable<T>,
    context: RequestContext,
  ): Promise<T> {
    return this.call(invoke, context);
  }
}
