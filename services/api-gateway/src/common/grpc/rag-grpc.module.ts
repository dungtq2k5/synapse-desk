import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  RAG_GRPC_CLIENT,
  RAG_PACKAGE_NAME,
  RAG_PROTO_PATHS,
  grpcClientOptions,
} from '@synapsedesk/grpc-proto';

/**
 * The gateway's single connection to `rag-service` — the one Python peer.
 *
 * Same shape as every other channel here, and one thing genuinely different:
 * the package name must match a string in ANOTHER LANGUAGE. Python's generated
 * stubs derive their service path from the same `package` line in the same
 * .proto, so a mismatch is not a compile error on either side — it is an
 * UNIMPLEMENTED at runtime, from a server that is running and healthy.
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
            configService.getOrThrow<string>('RAG_SERVICE_URL'),
          ),
        inject: [ConfigService],
      },
    ]),
  ],
  exports: [ClientsModule],
})
export class RagGrpcModule {}
