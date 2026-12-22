/**
 * @file Voice input: where a recording was dictated, the languages Whisper
 * detects, the upload's limits and types, and the error codes
 * `POST /transcriptions` answers. Read by the gateway, ingestion-service's
 * ledger and the clients.
 */

/**
 * Where a voice recording was dictated: the Ask box, or a ticket's reply box
 * (a requester's or an agent's). One `ai_transcriptions` row each.
 */
export enum TranscriptionSurface {
  ASK = 'ASK',
  TICKET_REPLY = 'TICKET_REPLY',
}

export const TRANSCRIPTION_SURFACES = Object.values(TranscriptionSurface);

/** Whether a surface sent by another service is one this build knows. */
export function isTranscriptionSurface(
  value: string,
): value is TranscriptionSurface {
  return TRANSCRIPTION_SURFACES.some((surface) => String(surface) === value);
}

/**
 * The languages speech-service's Whisper models detect, as ISO 639 codes:
 * what a transcription's `language` may be. Equal to `WHISPER_LANGUAGES` in
 * `services/speech-service/speech_service/languages.py` (repo-guards'
 * `transcription-languages.spec.ts`), which speech-service's own tests hold to
 * each pinned model's vocabulary. 99 codes.
 */
export const TRANSCRIPTION_LANGUAGES = [
  'af',
  'am',
  'ar',
  'as',
  'az',
  'ba',
  'be',
  'bg',
  'bn',
  'bo',
  'br',
  'bs',
  'ca',
  'cs',
  'cy',
  'da',
  'de',
  'el',
  'en',
  'es',
  'et',
  'eu',
  'fa',
  'fi',
  'fo',
  'fr',
  'gl',
  'gu',
  'ha',
  'haw',
  'he',
  'hi',
  'hr',
  'ht',
  'hu',
  'hy',
  'id',
  'is',
  'it',
  'ja',
  'jw',
  'ka',
  'kk',
  'km',
  'kn',
  'ko',
  'la',
  'lb',
  'ln',
  'lo',
  'lt',
  'lv',
  'mg',
  'mi',
  'mk',
  'ml',
  'mn',
  'mr',
  'ms',
  'mt',
  'my',
  'ne',
  'nl',
  'nn',
  'no',
  'oc',
  'pa',
  'pl',
  'ps',
  'pt',
  'ro',
  'ru',
  'sa',
  'sd',
  'si',
  'sk',
  'sl',
  'sn',
  'so',
  'sq',
  'sr',
  'su',
  'sv',
  'sw',
  'ta',
  'te',
  'tg',
  'th',
  'tk',
  'tl',
  'tr',
  'tt',
  'uk',
  'ur',
  'uz',
  'vi',
  'yi',
  'yo',
  'zh',
] as const;

export type TranscriptionLanguage = (typeof TRANSCRIPTION_LANGUAGES)[number];

/** Whether a language code sent by another service is one Whisper detects. */
export function isTranscriptionLanguage(
  value: string,
): value is TranscriptionLanguage {
  return (TRANSCRIPTION_LANGUAGES as readonly string[]).includes(value);
}

/**
 * The longest recording a transcription row may hold: speech-service refuses
 * audio past 61 s (`MAX_SECONDS` in `speech_service/audio.py`).
 */
export const MAX_TRANSCRIPTION_MS = 61_000;

/**
 * The largest recording `POST /transcriptions` accepts. Clients record mono at
 * 64 kbps or less, so 60 s stays well under it.
 */
export const TRANSCRIPTION_MAX_BYTES = 1024 * 1024;

/**
 * The upload types `POST /transcriptions` accepts, by base type: parameters
 * such as `;codecs=opus` are ignored. Chrome's MediaRecorder sends
 * `audio/webm`; Expo's recorder on Android writes MPEG-4/AAC, sent as
 * `audio/mp4` (`audio/m4a` and `audio/x-m4a` are its common aliases).
 */
export const TRANSCRIPTION_AUDIO_TYPES = [
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
] as const;

/**
 * The `details.code` of each error `POST /transcriptions` answers, for a
 * client to switch on rather than read the sentence. A 429 carries none: it is
 * the throttler's own, and its status names it.
 */
export enum TranscriptionErrorCode {
  /** 422: the recording held no speech. */
  NO_SPEECH = 'NO_SPEECH',
  /** 422: the recording didn't decode, or ran past 61 s. */
  AUDIO_UNREADABLE = 'AUDIO_UNREADABLE',
  /** 503: one transcription is running and the queue is full. */
  TRANSCRIPTION_BUSY = 'TRANSCRIPTION_BUSY',
  /** 502: speech-service failed or didn't answer in time. */
  TRANSCRIPTION_FAILED = 'TRANSCRIPTION_FAILED',
  /** 413: over `TRANSCRIPTION_MAX_BYTES`. */
  AUDIO_TOO_LARGE = 'AUDIO_TOO_LARGE',
  /** 415: not multipart, or a type outside `TRANSCRIPTION_AUDIO_TYPES`. */
  AUDIO_TYPE_UNSUPPORTED = 'AUDIO_TYPE_UNSUPPORTED',
}
