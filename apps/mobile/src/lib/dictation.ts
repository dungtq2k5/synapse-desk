import {
  customFetch,
  getTranscriptionsControllerTranscribeV1Url,
  type ApiResponseTranscriptionResponseDto,
  type TranscriptionResponseDto,
} from '@synapsedesk/api-client';
import {
  DICTATION_LIMIT_MS,
  TRANSCRIBE_TIMEOUT_MS,
} from '@synapsedesk/client-logic';
import type { TranscriptionSurface } from '@synapsedesk/contracts';
import {
  AudioQuality,
  getRecordingPermissionsAsync,
  IOSOutputFormat,
  PermissionStatus,
  requestRecordingPermissionsAsync,
  useAudioRecorder,
  type PermissionResponse,
  type RecordingOptions,
} from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

/** How a dictation is recorded: AAC in MPEG-4, mono, about 240 KB a minute. */
export const RECORDING_OPTIONS: RecordingOptions = {
  extension: '.m4a',
  // Whisper hears 16 kHz: more would only make the file bigger.
  sampleRate: 16_000,
  numberOfChannels: 1,
  bitRate: 32_000,
  // For the wave.
  isMeteringEnabled: true,
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
  ios: {
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.MEDIUM,
  },
  // Required by the type; the app runs on Android only.
  web: { mimeType: 'audio/webm', bitsPerSecond: 32_000 },
};

/** What the recording is sent as: one of the gateway's `audio/*` types. */
export const RECORDING_TYPE = 'audio/mp4';

/**
 * Whether the app may record: not asked yet, allowed, refused (Android asks
 * again), or refused for good, when only Android settings can allow it.
 */
export type MicPermission = 'undetermined' | 'granted' | 'denied' | 'blocked';

/** @example micPermission({ status: 'denied', canAskAgain: false, … }) // 'blocked' */
export function micPermission(
  answer: Pick<PermissionResponse, 'status' | 'canAskAgain'>,
): MicPermission {
  if (answer.status === PermissionStatus.GRANTED) return 'granted';
  if (!answer.canAskAgain) return 'blocked';
  return answer.status === PermissionStatus.DENIED ? 'denied' : 'undetermined';
}

/** A finished recording, in the app's cache until it's discarded. */
export type Recording = { uri: string; durationMs: number };

/** Deletes a recording's file; one already gone is fine. */
export function discard(recording: Pick<Recording, 'uri'>): void {
  const file = new File(recording.uri);
  if (file.exists) file.delete();
}

/**
 * Deletes the recordings an earlier run left behind (the app was killed while
 * recording or transcribing). Called once, when the app starts.
 */
export function discardLeftovers(): void {
  try {
    // Where expo-audio records, and how it names what it records.
    const folder = new Directory(Paths.cache, 'Audio');
    if (!folder.exists) return;
    for (const entry of folder.list()) {
      if (/^recording-.+\.m4a$/.test(entry.name)) entry.delete();
    }
  } catch (error) {
    console.warn('Deleting leftover recordings failed', error);
  }
}

/** What the microphone is doing; `stopping` until the file is complete. */
export type RecorderState = 'idle' | 'recording' | 'stopping';

/**
 * The microphone: asks for it, records, and hands each finished recording to
 * `onRecorded`, whether Stop was tapped, the minute ran out, or the app left
 * the front (a phone call does that too); null when the recording couldn't be
 * finished, so there is none. Cancel discards the recording.
 * The microphone is let go on every path: stop, cancel, a failed start, and
 * the screen going away. Whether the app may record is read again each time
 * it returns to the front, as Android settings may have changed it.
 *
 * @example
 * const mic = useRecorder((recording) => recording && void send(recording));
 * if ((await mic.start()) !== 'granted') showMicOff();
 */
export function useRecorder(onRecorded: (recording: Recording | null) => void) {
  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const [permission, setPermission] = useState<MicPermission>('undetermined');
  const [state, setState] = useState<RecorderState>('idle');
  const started = useRef<{ at: number; uri: string } | null>(null);
  const limit = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The start under way, which a second tap joins.
  const starting = useRef<Promise<MicPermission> | null>(null);
  // Android's prompt is open, which itself takes the app off the front.
  const asking = useRef(false);
  // What the next recording waits for: a stop, or a start called off.
  const ending = useRef<Promise<unknown>>(Promise.resolve());
  // Bumped by every way out: a start or a stop still under way then drops
  // what it was waiting for.
  const turn = useRef(0);
  const handOver = useRef(onRecorded);
  useEffect(() => {
    handOver.current = onRecorded;
  }, [onRecorded]);

  /** Lets the microphone go; the recording, or null when it's no use. */
  const finish = useCallback(
    (run: { at: number; uri: string }): Promise<Recording | null> => {
      if (limit.current) clearTimeout(limit.current);
      limit.current = null;
      started.current = null;
      const recording = { uri: run.uri, durationMs: Date.now() - run.at };
      const end = async () => {
        try {
          // Typed void, but it answers the file: without a `url` when
          // Android couldn't finish it, which doesn't throw.
          const answer: unknown = await recorder.stop();
          if (!answer || typeof answer !== 'object' || 'url' in answer) {
            return recording;
          }
          console.warn('The recording could not be finished');
        } catch (error) {
          console.warn('Stopping the recorder failed', error);
        }
        discard(recording);
        return null;
      };
      const ended = end();
      ending.current = ended;
      return ended;
    },
    [recorder],
  );

  const stop = useCallback(async () => {
    const run = started.current;
    if (!run) {
      // Not recording yet: the start under way is called off.
      if (starting.current && !asking.current) turn.current += 1;
      return;
    }
    const mine = turn.current;
    setState('stopping');
    const recording = await finish(run);
    if (turn.current !== mine) {
      if (recording) discard(recording);
      return;
    }
    setState('idle');
    handOver.current(recording);
  }, [finish]);

  const cancel = useCallback(async () => {
    turn.current += 1;
    setState('idle');
    if (starting.current) {
      ending.current = starting.current.catch(() => undefined);
      starting.current = null;
    }
    const run = started.current;
    const recording = run && (await finish(run));
    if (recording) discard(recording);
  }, [finish]);

  const begin = useCallback(async () => {
    const mine = turn.current;
    const before = ending.current;
    asking.current = true;
    const answer = await requestRecordingPermissionsAsync().finally(() => {
      asking.current = false;
    });
    const allowed = micPermission(answer);
    setPermission(allowed);
    if (allowed !== 'granted' || turn.current !== mine) return allowed;
    try {
      await before;
      await recorder.prepareToRecordAsync();
      if (turn.current === mine) recorder.record();
    } catch (error) {
      await recorder.stop().catch(() => undefined);
      if (turn.current !== mine) return allowed;
      throw error;
    }
    const { uri } = recorder;
    if (!uri) throw new Error('The recorder has no file');
    const run = { at: Date.now(), uri };
    if (turn.current !== mine) {
      const recording = await finish(run);
      if (recording) discard(recording);
      return allowed;
    }
    started.current = run;
    setState('recording');
    limit.current = setTimeout(() => void stop(), DICTATION_LIMIT_MS);
    return allowed;
  }, [recorder, stop, finish]);

  /**
   * Asks for the microphone and, once allowed, records. Answers whether it's
   * allowed; throws when the microphone can't start.
   */
  const start = useCallback((): Promise<MicPermission> => {
    if (started.current) return Promise.resolve('granted');
    if (starting.current) return starting.current;
    const mine = begin().finally(() => {
      if (starting.current === mine) starting.current = null;
    });
    starting.current = mine;
    return mine;
  }, [begin]);

  useEffect(() => {
    const read = () =>
      void getRecordingPermissionsAsync().then((answer) =>
        setPermission(micPermission(answer)),
      );
    read();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') read();
      else void stop();
    });
    return () => subscription.remove();
  }, [stop]);

  /** Hidden, not gone: a recording is handed over, a start is called off. */
  const leave = useCallback(
    () => (starting.current ? cancel() : stop()),
    [cancel, stop],
  );

  /** The loudest moment since the last call, in dBFS; silent when not recording. */
  const level = useCallback(
    () => recorder.getStatus().metering ?? -Infinity,
    [recorder],
  );

  // Leaving the screen discards the recording; the recorder itself is
  // released (and the microphone with it) by `useAudioRecorder`.
  useEffect(
    () => () => {
      turn.current += 1;
      if (limit.current) clearTimeout(limit.current);
      const run = started.current;
      started.current = null;
      if (run) discard(run);
    },
    [],
  );

  return { permission, state, start, stop, cancel, leave, level };
}

/**
 * Sends a recording to `POST /transcriptions` and answers its text. Gives up
 * after 50 s; `signal` aborts it sooner (Cancel). A refusal throws the
 * gateway's `ApiError`, whose `details.code` is a `TranscriptionErrorCode`
 * (none on a 429); no answer throws the abort's or the network's error.
 *
 * @example const { text } = await transcribe(recording, TranscriptionSurface.ASK, controller.signal);
 */
export async function transcribe(
  recording: Pick<Recording, 'uri'>,
  surface: TranscriptionSurface,
  signal?: AbortSignal,
): Promise<TranscriptionResponseDto> {
  const form = new FormData();
  // Expo's fetch (the app's global one) reads a part's `bytes()`, and refuses
  // React Native's `{ uri }`. Not the `File` itself: Android calls an .m4a
  // `audio/mpeg`. The DOM typing knows only `Blob`.
  const part = {
    name: 'recording.m4a',
    type: RECORDING_TYPE,
    bytes: () => new File(recording.uri).bytes(),
  };
  form.append('audio', part as unknown as Blob);
  form.append('surface', surface);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel);
  try {
    const answer = await customFetch<ApiResponseTranscriptionResponseDto>(
      getTranscriptionsControllerTranscribeV1Url(),
      { method: 'POST', body: form, signal: controller.signal },
    );
    return answer.data;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}
