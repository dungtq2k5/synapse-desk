import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  RAG_GRPC_CLIENT,
  RAG_PACKAGE_NAME,
  RAG_PROTO_PATHS,
  grpcClientOptions,
} from '@synapsedesk/grpc-proto';
import { RagReferenceService } from './rag-reference.service';

/**
 * ingestion-service's connection to rag-service, for the `CONFLICTING`
 * judge: generation, its boundary and its billing live there.
 *
 * Always registered so DI resolves; the URL is optional only under test,
 * where suites fake the judge.
 */
@Global()
@Module({
  imports: [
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
    ]),
  ],
  providers: [RagReferenceService],
  exports: [RagReferenceService],
})
export class RagClientModule {}
