import type { INestApplication } from '@nestjs/common';
import { MicroserviceOptions, Transport } from '@nestjs/microservices';
import {
  DRAINING_SERVER_OPTIONS,
  ShutdownCoordinator,
} from '@synapsedesk/nest-common';
import {
  GRPC_CHANNEL_OPTIONS,
  GRPC_LOADER_OPTIONS,
  OPS_PACKAGE_NAMES,
  OPS_PROTO_PATHS,
} from './constants';

/**
 * Connects a service's gRPC server, on `GRPC_HOST:GRPC_PORT`: its own package
 * plus the ops ones, so probes and `/version` ride the same port. The shutdown
 * order (`ShutdownCoordinator`) closes it once readiness has been red for the
 * grace period.
 *
 * Shared because both ends of a call must use the same channel and loader
 * options, and a server missing the ops packages can't be probed.
 *
 * @example connectGrpcServer(app, AUTH_PACKAGE_NAME, AUTH_PROTO_PATHS);
 */
export function connectGrpcServer(
  app: INestApplication,
  packageName: string,
  protoPaths: readonly string[],
): void {
  const grpc = app.connectMicroservice<MicroserviceOptions>({
    transport: Transport.GRPC,
    options: {
      package: [packageName, ...OPS_PACKAGE_NAMES],
      protoPath: [...protoPaths, ...OPS_PROTO_PATHS],
      url: `${process.env.GRPC_HOST}:${process.env.GRPC_PORT}`,
      ...GRPC_CHANNEL_OPTIONS,
      loader: GRPC_LOADER_OPTIONS,
      ...DRAINING_SERVER_OPTIONS,
    },
  });

  app
    .get(ShutdownCoordinator)
    .register('accepting', 'grpc server', () =>
      grpc.getTransportServer().close(),
    );
}
