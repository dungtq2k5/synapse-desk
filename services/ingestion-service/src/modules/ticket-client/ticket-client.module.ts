import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  TICKET_GRPC_CLIENT,
  TICKET_PACKAGE_NAME,
  TICKET_PROTO_PATHS,
  grpcClientOptions,
} from '@synapsedesk/grpc-proto';
import { TicketReferenceService } from './ticket-reference.service';

/**
 * ingestion-service's connection to ticket-service.
 *
 * For `NEGATIVE_FEEDBACK`: the ratings of AI answers live with the answers, in
 * ticket-service, and the flag policy lives here, in `DocumentFlagWriter`.
 */
@Global()
@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: TICKET_GRPC_CLIENT,
        useFactory: (configService: ConfigService) =>
          grpcClientOptions(
            TICKET_PACKAGE_NAME,
            TICKET_PROTO_PATHS,
            configService.getOrThrow<string>('TICKET_SERVICE_URL'),
          ),
        inject: [ConfigService],
      },
    ]),
  ],
  providers: [TicketReferenceService],
  exports: [TicketReferenceService],
})
export class TicketClientModule {}
