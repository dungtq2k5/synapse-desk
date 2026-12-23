import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { status as GrpcStatus } from '@grpc/grpc-js';
import {
  isTranscriptionLanguage,
  RequestContext,
  TranscriptionErrorCode,
  type TranscriptionLanguage,
  TranscriptionSurface,
} from '@synapsedesk/contracts';
import { toProtoTimestamp, TranscribeResponse } from '@synapsedesk/grpc-proto';
import {
  formatErrorMsg,
  grpcDetailsOf,
  grpcStatusCodeOf,
  NO_TENANT_MESSAGE,
  inBackground,
} from '@synapsedesk/nest-common';
import { withDetails } from '../../common/filters/client-safe-message';
import { MetricsRegistry } from '../metrics/metrics.registry';
import { SpeechGrpcClient } from './speech-grpc.client';
import { AiLedgerGrpcClient } from './ai-ledger-grpc.client';
import { TranscriptionResponseDto } from './dto/rest/transcription-response.dto';

/**
 * Voice recordings to text: speech-service transcribes, and the gateway
 * records the transcription on the ledger afterwards.
 */
@Injectable()
export class TranscriptionsService {
  private readonly logger = new Logger(TranscriptionsService.name);

  constructor(
    private readonly speech: SpeechGrpcClient,
    private readonly ledger: AiLedgerGrpcClient,
    private readonly metrics: MetricsRegistry,
  ) {}

  /**
   * The recording's text, or an error whose `details.code` names the case.
   * A caller with no organization (a Super Admin) is refused before dialing.
   *
   * @example await transcriptions.transcribe(audio, 'audio/webm', TranscriptionSurface.ASK, context) // { text, language, durationMs }
   */
  async transcribe(
    audio: Buffer,
    contentType: string,
    surface: TranscriptionSurface,
    context: RequestContext,
  ): Promise<TranscriptionResponseDto> {
    const organizationId = context.organizationId;
    if (!organizationId) throw new BadRequestException(NO_TENANT_MESSAGE);

    let reply: TranscribeResponse;
    try {
      reply = await this.speech.transcribe({ audio, contentType }, context);
    } catch (error) {
      throw this.refusal(error);
    }

    const language = this.languageOf(reply);
    this.record(organizationId, context.sub, surface, reply, language);

    return { text: reply.text, language, durationMs: reply.durationMs };
  }

  /**
   * speech-service's language code, which is always one Whisper detects
   * (`TRANSCRIPTION_LANGUAGES`). Any other is a peer bug: logged, and 502
   * like every failed transcription, never passed on or recorded.
   */
  private languageOf(reply: TranscribeResponse): TranscriptionLanguage {
    if (isTranscriptionLanguage(reply.language)) return reply.language;

    this.logger.error(
      `speech-service sent the language ${JSON.stringify(reply.language)}, which Whisper never detects`,
    );
    throw withDetails(
      new BadGatewayException("The recording couldn't be transcribed"),
      { code: TranscriptionErrorCode.TRANSCRIPTION_FAILED },
    );
  }

  /** speech-service's answer as the client should see it, one code each. */
  private refusal(error: unknown): HttpException {
    switch (grpcStatusCodeOf(error)) {
      case GrpcStatus.RESOURCE_EXHAUSTED:
        return withDetails(
          new ServiceUnavailableException(
            'Voice transcription is busy. Try again in a moment',
          ),
          { code: TranscriptionErrorCode.TRANSCRIPTION_BUSY },
        );
      case GrpcStatus.FAILED_PRECONDITION:
        return withDetails(
          new UnprocessableEntityException('No speech was heard'),
          { code: TranscriptionErrorCode.NO_SPEECH },
        );
      case GrpcStatus.INVALID_ARGUMENT:
        // speech-service's own sentence ("longer than 61 seconds", "could not
        // be read"): fixed text it writes for a person, never libav's.
        return withDetails(
          new UnprocessableEntityException(
            grpcDetailsOf(error) ?? 'The recording could not be read',
          ),
          { code: TranscriptionErrorCode.AUDIO_UNREADABLE },
        );
      default:
        this.logger.error(`Transcription failed: ${formatErrorMsg(error)}`);
        return withDetails(
          new BadGatewayException("The recording couldn't be transcribed"),
          { code: TranscriptionErrorCode.TRANSCRIPTION_FAILED },
        );
    }
  }

  /**
   * Records the transcription on the ledger, without holding the response:
   * the person keeps their text whatever happens here. A failed write is
   * logged as an error and counted (`transcription_ledger_failures_total`),
   * which an alert watches.
   */
  private record(
    organizationId: string,
    userId: string,
    surface: TranscriptionSurface,
    reply: TranscribeResponse,
    language: TranscriptionLanguage,
  ): void {
    inBackground(
      this.ledger
        .record({
          organizationId,
          userId,
          surface,
          durationMs: reply.durationMs,
          language,
          transcriptionId: randomUUID(),
          occurredAt: toProtoTimestamp(new Date()),
        })
        .catch((error: unknown) => {
          this.metrics.transcriptionLedgerFailures.inc();
          this.logger.error(
            `Could not record a transcription for ${organizationId}: ${formatErrorMsg(error)}`,
          );
        }),
    );
  }
}
