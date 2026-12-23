import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import {
  SPEECH_GRPC_CLIENT,
  SPEECH_PACKAGE_NAME,
  SPEECH_PROTO_PATHS,
  grpcClientOptions,
} from '@synapsedesk/grpc-proto';

/**
 * The gateway's single connection to `speech-service`, the Python peer that
 * transcribes voice recordings. Its package name must match the one Python's
 * stubs read from the same .proto, as rag-service's must.
 */
@Global()
@Module({
  imports: [
    ClientsModule.registerAsync([
      {
        name: SPEECH_GRPC_CLIENT,
        useFactory: (configService: ConfigService) =>
          grpcClientOptions(
            SPEECH_PACKAGE_NAME,
            SPEECH_PROTO_PATHS,
            configService.getOrThrow<string>('SPEECH_SERVICE_URL'),
          ),
        inject: [ConfigService],
      },
    ]),
  ],
  exports: [ClientsModule],
})
export class SpeechGrpcModule {}
