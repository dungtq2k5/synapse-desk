/** @file How every service registers a gRPC client to a peer. */

import { Transport, type GrpcOptions } from '@nestjs/microservices';
import { GRPC_CHANNEL_OPTIONS, GRPC_LOADER_OPTIONS } from './constants';

/**
 * A gRPC client's transport options: the peer's package and protos at `url`,
 * with the channel and loader options both ends agree on. The URL is read by
 * the service, so its env key stays declared where it is read.
 *
 * @example useFactory: (configService: ConfigService) =>
 *   grpcClientOptions(AUTH_PACKAGE_NAME, AUTH_PROTO_PATHS, configService.getOrThrow<string>('AUTH_SERVICE_URL'))
 */
export function grpcClientOptions(
  packageName: string,
  protoPath: string | string[],
  url: string,
): GrpcOptions {
  return {
    transport: Transport.GRPC,
    options: {
      package: packageName,
      protoPath,
      url,
      ...GRPC_CHANNEL_OPTIONS,
      loader: GRPC_LOADER_OPTIONS,
    },
  };
}
