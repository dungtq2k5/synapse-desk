import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import {
  SPEECH_GRPC_CLIENT,
  SPEECH_SERVICE_NAME,
  SpeechServiceClient,
  TranscribeRequest,
  TranscribeResponse,
} from '@synapsedesk/grpc-proto';
import { RequestContext } from '@synapsedesk/contracts';
import { BaseGrpcClient } from '../../common/grpc/base-grpc.client';

/**
 * Long enough for a recording that waits its turn: speech-service runs one
 * transcription at a time with two queued, and a 60 s recording takes up
 * to about 10 s, so the last in the queue answers after about 30 s.
 */
const TRANSCRIBE_DEADLINE_MS = 45_000;

/** The gateway's adapter for `speech-service`. */
@Injectable()
export class SpeechGrpcClient extends BaseGrpcClient implements OnModuleInit {
  protected readonly serviceName = 'speech-service';

  private speech!: SpeechServiceClient;

  constructor(@Inject(SPEECH_GRPC_CLIENT) private readonly client: ClientGrpc) {
    super();
  }

  onModuleInit(): void {
    this.speech =
      this.client.getService<SpeechServiceClient>(SPEECH_SERVICE_NAME);
  }

  /** The recording's text, language and length; speech-service's errors as sent. */
  transcribe(
    request: TranscribeRequest,
    context: RequestContext,
  ): Promise<TranscribeResponse> {
    return this.call(
      (metadata) => this.speech.transcribe(request, metadata),
      context,
      TRANSCRIBE_DEADLINE_MS,
    );
  }
}
