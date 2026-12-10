import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  INGESTION_GRPC_CLIENT,
  INGESTION_PACKAGE_NAME,
  INGESTION_PROTO_PATHS,
  grpcClientOptions,
} from '@synapsedesk/grpc-proto';

/**
 * The gateway's single connection to ingestion-service.
 *
 * `@Global` for the same reason `TicketGrpcModule` is: Domain C's surface will
 * spread across several gateway modules (documents now, knowledge search and
 * ingestion jobs later) and every one of them must share ONE channel.
 * Registering per module would open several connections to one peer, each with
 * its own keepalive.
 */
@Global()
@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: INGESTION_GRPC_CLIENT,
        useFactory: (configService: ConfigService) =>
          grpcClientOptions(
            INGESTION_PACKAGE_NAME,
            INGESTION_PROTO_PATHS,
            configService.getOrThrow<string>('INGESTION_SERVICE_URL'),
          ),
        inject: [ConfigService],
      },
    ]),
  ],
  exports: [ClientsModule],
})
export class IngestionGrpcModule {}
