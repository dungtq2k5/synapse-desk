import { ApiProperty } from '@nestjs/swagger';
import {
  TRANSCRIPTION_LANGUAGES,
  type TranscriptionLanguage,
} from '@synapsedesk/contracts';

/** A recording's words, to be placed in the box unsent. */
export class TranscriptionResponseDto {
  /** What was said, as Whisper heard it. Never empty: no speech is a 422. */
  text!: string;
  /** The language Whisper detected, as an ISO 639 code ("en", "vi", "haw"). */
  @ApiProperty({ enum: TRANSCRIPTION_LANGUAGES })
  language!: TranscriptionLanguage;
  /** The recording's length. */
  durationMs!: number;
}
