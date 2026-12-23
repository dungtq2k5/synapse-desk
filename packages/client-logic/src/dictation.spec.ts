import { ApiError } from '@synapsedesk/api-client';
import { TranscriptionErrorCode } from '@synapsedesk/contracts';
import {
  DICTATION_LIMIT_MS,
  insertDictation,
  nextWave,
  overLimitAlert,
  recordingClock,
  SILENT_WAVE,
  transcriptionAlert,
  voiceRecordingsHelp,
  voiceRecordingsTile,
  waveBarHeight,
} from './dictation';

describe('insertDictation', () => {
  it.each([
    ['an empty box', '', null, 'Hello', 'Hello', 5],
    ['the end of a box never focused', 'Hi', null, 'there', 'Hi there', 8],
    [
      'between two words',
      'Hi there',
      { start: 2, end: 2 },
      'Maya',
      'Hi Maya there',
      7,
    ],
    ['after a space', 'Hi ', { start: 3, end: 3 }, 'Maya', 'Hi Maya', 7],
    [
      'before a space',
      'Hi there',
      { start: 0, end: 0 },
      'Oh',
      'Oh Hi there',
      2,
    ],
    ['after a newline', 'Hi\n', { start: 3, end: 3 }, 'Maya', 'Hi\nMaya', 7],
    [
      'over a selection',
      'Hi you there',
      { start: 3, end: 6 },
      'Maya',
      'Hi Maya there',
      7,
    ],
    ['trimmed words', 'Hi', null, '  there ', 'Hi there', 8],
  ] as const)('**%s**', (_, value, caret, words, expected, at) => {
    expect(insertDictation(value, caret, words, 20_000)).toEqual({
      value: expected,
      caret: at,
    });
  });

  it('**inserts nothing past the limit**, and fills it exactly', () => {
    expect(insertDictation('abc', null, 'de', 5)).toBeNull();
    expect(insertDictation('abc', null, 'd', 5)).toEqual({
      value: 'abc d',
      caret: 5,
    });
  });
});

describe('recordingClock', () => {
  it.each([
    [0, '0:00 / 1:00'],
    [12_400, '0:12 / 1:00'],
    [59_999, '0:59 / 1:00'],
    [DICTATION_LIMIT_MS, '1:00 / 1:00'],
    [61_000, '1:00 / 1:00'],
  ])('%d ms reads %s', (ms, text) => {
    expect(recordingClock(ms)).toBe(text);
  });
});

describe('the recording wave', () => {
  it.each([
    ['no sound at all', -Infinity, 3],
    ['Android’s silence', -160, 3],
    ['quiet', -40, 3],
    ['a quarter of the way up', -30, 8.25],
    ['halfway', -20, 13.5],
    ['the loudest there is', 0, 24],
    ['past the loudest', 1, 24],
  ])('**%s** (%d dBFS) is %d px', (_, level, height) => {
    expect(waveBarHeight(level)).toBe(height);
  });

  it('**starts as 40 dots, and moves one bar on per level**, newest last', () => {
    expect(SILENT_WAVE).toEqual(Array(40).fill(3));
    const wave = nextWave(nextWave(SILENT_WAVE, -20), 0);
    expect(wave).toHaveLength(40);
    expect(wave.slice(-3)).toEqual([3, 13.5, 24]);
    expect(SILENT_WAVE).toEqual(Array(40).fill(3));
  });
});

describe('transcriptionAlert', () => {
  const refusal = (status: number, error: string, code?: string) =>
    new ApiError(status, { error, ...(code && { details: { code } }) });
  const title = 'Couldn’t turn your recording into text';

  it.each([
    [
      refusal(422, 'No speech was heard!', TranscriptionErrorCode.NO_SPEECH),
      false,
    ],
    [
      refusal(
        502,
        "The recording couldn't be transcribed!",
        TranscriptionErrorCode.TRANSCRIPTION_FAILED,
      ),
      true,
    ],
    [
      refusal(
        503,
        'Voice transcription is busy. Try again in a moment!',
        TranscriptionErrorCode.TRANSCRIPTION_BUSY,
      ),
      true,
    ],
    [refusal(429, 'Too many requests. Try again in 40 seconds!'), true],
  ])('**%s** shows the server’s sentence, Try again %s', (failure, retry) => {
    expect(transcriptionAlert(failure)).toEqual({
      title,
      text: (failure.body as { error: string }).error,
      retry,
    });
  });

  it('**switches on the code, never the text**', () => {
    expect(transcriptionAlert(refusal(422, 'No speech was heard!')).retry).toBe(
      true,
    );
  });

  it('**no answer asks to check the connection**, with Try again', () => {
    for (const failure of [
      new TypeError('Failed to fetch'),
      new DOMException('timed out', 'TimeoutError'),
      undefined,
    ]) {
      expect(transcriptionAlert(failure)).toEqual({
        title,
        text: 'Check your connection and try again.',
        retry: true,
      });
    }
  });

  it('the over-limit alert names the limit', () => {
    expect(overLimitAlert(20_000)).toEqual({
      title: 'Couldn’t add your words',
      text: 'Your message would be over 20,000 characters. Shorten it, then try again.',
      retry: true,
    });
  });
});

describe('the Voice recordings tile', () => {
  it.each([
    [312, 8_880_000, '312', '148 minutes of audio this cycle'],
    [2, 60_000, '2', '1 minute of audio this cycle'],
    [1, 59_999, '1', 'Less than a minute of audio this cycle'],
    [1200, 3_600_000, '1,200', '60 minutes of audio this cycle'],
    [0, 0, '—', 'No recordings yet this cycle'],
  ])('%d recordings, %d ms', (count, ms, figure, line) => {
    expect(voiceRecordingsTile(count, ms)).toEqual({ figure, line });
  });

  it('dates the help text from the cycle start, month first', () => {
    expect(voiceRecordingsHelp('2026-10-01T00:00:00Z', 'UTC')).toBe(
      'Recordings turned into text since Oct 1, 2026. They don’t use the AI allowance.',
    );
  });
});
