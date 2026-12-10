import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  NOTIFICATION_GRPC_CLIENT,
  NOTIFICATION_PACKAGE_NAME,
  NOTIFICATION_PROTO_PATHS,
  grpcClientOptions,
} from '@synapsedesk/grpc-proto';

/**
 * The gateway's single connection to notification-service.
 *
 * New because that service had no gRPC server until Domain E's feed existed: it
 * consumed NATS events and wrote rows nobody could read back. `@Global` like
 * the others, so one channel is shared rather than one per feature module.
 */
@Global()
@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: NOTIFICATION_GRPC_CLIENT,
        useFactory: (configService: ConfigService) =>
          grpcClientOptions(
            NOTIFICATION_PACKAGE_NAME,
            NOTIFICATION_PROTO_PATHS,
            configService.getOrThrow<string>('NOTIFICATION_SERVICE_URL'),
          ),
        inject: [ConfigService],
      },
    ]),
  ],
  exports: [ClientsModule],
})
export class NotificationGrpcModule {}
