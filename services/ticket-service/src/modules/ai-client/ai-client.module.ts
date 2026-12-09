import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  INGESTION_GRPC_CLIENT,
  INGESTION_PACKAGE_NAME,
  INGESTION_PROTO_PATHS,
  RAG_GRPC_CLIENT,
  RAG_PACKAGE_NAME,
  RAG_PROTO_PATHS,
  grpcClientOptions,
} from '@synapsedesk/grpc-proto';
import { RagClientService } from './rag-client.service';
import { LedgerClientService } from './ledger-client.service';
import { AttachmentExtractorClient } from './attachment-extractor.client';

/**
 * The `rag-service` seam, in its own module so both the message thread
 * (`invokeAi`) and the AI Co-Pilot surface share one instance and
 * one availability check.
 */
@Module({
  imports: [
    // Optional at the URL level, not at the module level: the client is always
    // registered so DI resolves, and `RagClientService` refuses at call time
    // when `RAG_SERVICE_URL` is unset. A conditional registration would make a
    // missing URL a boot crash for a feature that is allowed to be absent.
    ClientsModule.registerAsync([
      {
        name: RAG_GRPC_CLIENT,
        useFactory: (configService: ConfigService) =>
          grpcClientOptions(
            RAG_PACKAGE_NAME,
            RAG_PROTO_PATHS,
            configService.get<string>('RAG_SERVICE_URL') ?? 'localhost:0',
          ),
        inject: [ConfigService],
      },
      {
        name: INGESTION_GRPC_CLIENT,
        useFactory: (configService: ConfigService) =>
          // Required outside test, like `RAG_SERVICE_URL` (env.validation).
          // In test it may be absent, and both calls then fail and are
          // logged, which costs a metric or a file's text — not a reply.
          grpcClientOptions(
            INGESTION_PACKAGE_NAME,
            INGESTION_PROTO_PATHS,
            configService.get<string>('INGESTION_SERVICE_URL') ?? 'localhost:0',
          ),
        inject: [ConfigService],
      },
    ]),
  ],
  providers: [RagClientService, LedgerClientService, AttachmentExtractorClient],
  exports: [RagClientService, LedgerClientService, AttachmentExtractorClient],
})
export class AiClientModule {}
