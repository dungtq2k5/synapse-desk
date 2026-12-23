/**
 * @file Dictation in a chat box: where the words land, the recording's clock
 * and wave, what each refused transcription shows, and the AI usage tile's words. The
 * web and the app record differently; these rules are the same on both.
 */

import { TranscriptionErrorCode } from '@synapsedesk/contracts';
import { dayDate } from './format';

/** A recording stops by itself at this length and is transcribed. */
export const DICTATION_LIMIT_MS = 60_000;

/**
 * How long after a box's buttons change places (the mic and Send for Stop and
 * Cancel, or back) a press still belongs to what was there before: the second of
 * a double press, or a Cancel pressed just as the words arrive.
 */
export const DOUBLE_PRESS_MS = 500;

/** The client's own wait for a transcription, above the gateway's 45 s. */
export const TRANSCRIBE_TIMEOUT_MS = 50_000;

/** The recording wave: how many bars, each a moment's loudness, newest last. */
export const WAVE_BARS = 40;

/** How often the wave moves one bar on. */
export const WAVE_BAR_MS = 100;

/**
 * The level at or below which a bar is a dot. In dBFS, the PEAK of the bar's
 * moment, as Android gives it: an average reads some 10 dB lower.
 */
export const WAVE_QUIET_DB = -40;

/** The level, a peak in dBFS, at or above which a bar is at its tallest. */
export const WAVE_LOUD_DB = 0;

/**
 * A bar's height in px for a peak in dBFS: 3 (a dot) when quiet, 24 when loud.
 *
 * @example waveBarHeight(-20) // 13.5
 */
export function waveBarHeight(level: number): number {
  const loudness = (level - WAVE_QUIET_DB) / (WAVE_LOUD_DB - WAVE_QUIET_DB);
  return 3 + 21 * Math.min(Math.max(loudness, 0), 1);
}

/** The bars' heights as a recording starts: a full row of dots. */
export const SILENT_WAVE: readonly number[] = Array<number>(WAVE_BARS).fill(
  waveBarHeight(-Infinity),
);

/** The bars' heights with `level` heard next: the oldest goes. */
export function nextWave(wave: readonly number[], level: number): number[] {
  return [...wave.slice(1), waveBarHeight(level)];
}

/** Where the words go: the caret or selection, or null when never focused. */
export type Caret = { start: number; end: number } | null;

/**
 * The box with the words put in at the caret (at the end when it was never
 * focused), a selection replaced as typing would. One space goes before the
 * words when the character before isn't whitespace, and one after when the
 * character after isn't. Null when the result would be over `limit`: nothing
 * is inserted and nothing is cut.
 *
 * @example insertDictation('Hi there', { start: 2, end: 2 }, 'Maya', 20000) // { value: 'Hi Maya there', caret: 7 }
 */
export function insertDictation(
  value: string,
  caret: Caret,
  words: string,
  limit: number,
): { value: string; caret: number } | null {
  const start = caret?.start ?? value.length;
  const end = caret?.end ?? value.length;
  const before = start > 0 && !/\s/u.test(value[start - 1]) ? ' ' : '';
  const after = end < value.length && !/\s/u.test(value[end]) ? ' ' : '';
  const text = words.trim();
  const next = value.slice(0, start) + before + text + after + value.slice(end);

  if (next.length > limit) return null;
  return { value: next, caret: start + before.length + text.length };
}

/**
 * The recording's clock against the limit, whole seconds.
 *
 * @example recordingClock(12_400) // '0:12 / 1:00'
 */
export function recordingClock(elapsedMs: number): string {
  const clock = (ms: number) => {
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };
  return `${clock(Math.min(elapsedMs, DICTATION_LIMIT_MS))} / ${clock(DICTATION_LIMIT_MS)}`;
}

/** An inline alert a dictation shows; `retry` offers Try again. */
export type DictationAlert = { title: string; text: string; retry: boolean };

const NOT_TRANSCRIBED = 'Couldn’t turn your recording into text';

/** Recording didn't start, and not for want of access or a microphone. */
export const RECORDING_NOT_STARTED: DictationAlert = {
  title: 'Couldn’t start recording',
  text: 'Another app may be using the microphone. Close that app, then try again. You can still type.',
  retry: false,
};

/** The words would pass the box's limit: nothing was inserted. */
export function overLimitAlert(limit: number): DictationAlert {
  return {
    title: 'Couldn’t add your words',
    text: `Your message would be over ${limit.toLocaleString('en-US')} characters. Shorten it, then try again.`,
    retry: true,
  };
}

/**
 * What a failed transcription shows. A refusal reads `details.code`, never
 * the text: "Nothing heard" has no Try again, since the same audio gives the
 * same answer. The throttler's 429 carries no code. A failure with no status
 * (offline, the client's own timeout) asks to check the connection. The
 * server's sentence is shown as it arrives.
 *
 * @example transcriptionAlert(new ApiError(422, { error: 'No speech was heard!', details: { code: 'NO_SPEECH' } })) // { title: 'Couldn’t turn your recording into text', text: 'No speech was heard!', retry: false }
 */
export function transcriptionAlert(failure: unknown): DictationAlert {
  const { status, details, message } = (failure ?? {}) as {
    status?: unknown;
    details?: { code?: unknown } | null;
    message?: unknown;
  };
  if (typeof status !== 'number' || typeof message !== 'string') {
    return {
      title: NOT_TRANSCRIBED,
      text: 'Check your connection and try again.',
      retry: true,
    };
  }
  return {
    title: NOT_TRANSCRIBED,
    text: message,
    retry: details?.code !== TranscriptionErrorCode.NO_SPEECH,
  };
}

/**
 * The AI usage tile's figure and line for the cycle's recordings: whole
 * minutes, rounded down.
 *
 * @example voiceRecordingsTile(312, 8_880_000) // { figure: '312', line: '148 minutes of audio this cycle' }
 */
export function voiceRecordingsTile(
  count: number,
  totalMs: number,
): { figure: string; line: string } {
  if (count === 0) {
    return { figure: '—', line: 'No recordings yet this cycle' };
  }
  const minutes = Math.floor(totalMs / 60_000);
  const audio =
    minutes === 0
      ? 'Less than a minute'
      : `${minutes.toLocaleString('en-US')} minute${minutes === 1 ? '' : 's'}`;
  return {
    figure: count.toLocaleString('en-US'),
    line: `${audio} of audio this cycle`,
  };
}

/**
 * The tile's help text, dated from the cycle's start.
 *
 * @example voiceRecordingsHelp('2026-10-01T00:00:00Z', 'UTC') // 'Recordings turned into text since Oct 1, 2026. They don’t use the AI allowance.'
 */
export function voiceRecordingsHelp(
  cycleStart: string,
  timeZone?: string,
): string {
  return `Recordings turned into text since ${dayDate(cycleStart, timeZone)}. They don’t use the AI allowance.`;
}
