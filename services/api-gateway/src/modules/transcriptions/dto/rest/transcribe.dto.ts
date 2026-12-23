import { ApiProperty } from '@nestjs/swagger';
import { Allow, IsEnum } from 'class-validator';
import {
  TRANSCRIPTION_AUDIO_TYPES,
  TRANSCRIPTION_MAX_BYTES,
  TranscriptionSurface,
} from '@synapsedesk/contracts';

/** `POST /transcriptions`' multipart form: the recording, and where it was dictated. */
export class TranscribeDto {
  /** The recording; `AudioUploadInterceptor` reads and checks it. */
  @ApiProperty({
    type: 'string',
    format: 'binary',
    description:
      `The recording, at most ${TRANSCRIPTION_MAX_BYTES} bytes, of type ` +
      `${TRANSCRIPTION_AUDIO_TYPES.join(', ')} (parameters such as ` +
      '`;codecs=opus` are ignored).',
  })
  // The file reaches the request, never the body: this only lets the name
  // through the body pipe.
  @Allow()
  audio!: unknown;

  /** Where the person dictated: the Ask box, or a ticket's reply box. */
  @IsEnum(TranscriptionSurface)
  surface!: TranscriptionSurface;
}
