import {
  customFetch,
  getTranscriptionsControllerTranscribeV1Url,
  type ApiResponseTranscriptionResponseDto,
  type TranscriptionResponseDto,
} from '@synapsedesk/api-client';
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
import { File } from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

/** The longest recording: at a minute it stops by itself and is handed over. */
const LIMIT_MS = 60_000;

/** How long a transcription may take before the app gives up on it. */
const TIMEOUT_MS = 50_000;

/** How a dictation is recorded: AAC in MPEG-4, mono, about 240 KB a minute. */
export const RECORDING_OPTIONS: RecordingOptions = {
  extension: '.m4a',
  // Whisper hears 16 kHz: more would only make the file bigger.
  sampleRate: 16_000,
  numberOfChannels: 1,
  bitRate: 32_000,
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
 * The microphone: asks for it, records, and hands each finished recording to
 * `onRecorded`, whether Stop was tapped, the minute ran out, or the app left
 * the front (a phone call does that too). Cancel discards the recording.
 * The microphone is let go on every path: stop, cancel, a failed start, and
 * the screen going away. Whether the app may record is read again each time
 * it returns to the front, as Android settings may have changed it.
 *
 * @example
 * const mic = useRecorder((recording) => void send(recording));
 * if ((await mic.start()) !== 'granted') showMicOff();
 */
export function useRecorder(onRecorded: (recording: Recording) => void) {
  const recorder = useAudioRecorder(RECORDING_OPTIONS);
  const [permission, setPermission] = useState<MicPermission>('undetermined');
  const [recording, setRecording] = useState(false);
  const started = useRef<{ at: number; uri: string | null } | null>(null);
  const limit = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The start under way, which a second tap joins.
  const starting = useRef<Promise<MicPermission> | null>(null);
  // Counts the stops: one that lands while a start prepares calls it off.
  const stops = useRef(0);
  const gone = useRef(false);
  const handOver = useRef(onRecorded);
  useEffect(() => {
    handOver.current = onRecorded;
  }, [onRecorded]);

  /** Stops the recorder, if it runs; the file it wrote, or null. */
  const halt = useCallback(async () => {
    stops.current += 1;
    if (limit.current) clearTimeout(limit.current);
    limit.current = null;
    const run = started.current;
    if (!run) return null;
    started.current = null;
    setRecording(false);
    await recorder.stop();
    const uri = recorder.uri ?? run.uri;
    return uri ? { uri, durationMs: Date.now() - run.at } : null;
  }, [recorder]);

  const stop = useCallback(async () => {
    const done = await halt();
    if (!done) return;
    if (gone.current) discard(done);
    else handOver.current(done);
  }, [halt]);

  const cancel = useCallback(async () => {
    const done = await halt();
    if (done) discard(done);
  }, [halt]);

  const begin = useCallback(async () => {
    const answer = await requestRecordingPermissionsAsync();
    const allowed = micPermission(answer);
    if (gone.current) return allowed;
    setPermission(allowed);
    if (allowed !== 'granted') return allowed;
    // Read after the answer: Android's prompt itself takes the app off the front.
    const before = stops.current;
    try {
      await recorder.prepareToRecordAsync();
      if (stops.current === before) recorder.record();
    } catch (error) {
      await recorder.stop().catch(() => undefined);
      if (gone.current) return allowed;
      throw error;
    }
    const { uri } = recorder;
    if (stops.current !== before) {
      await recorder.stop();
      if (uri) discard({ uri });
      return allowed;
    }
    started.current = { at: Date.now(), uri };
    setRecording(true);
    limit.current = setTimeout(() => void stop(), LIMIT_MS);
    return allowed;
  }, [recorder, stop]);

  /**
   * Asks for the microphone and, once allowed, records. Answers whether it's
   * allowed; throws when the microphone can't start.
   */
  const start = useCallback((): Promise<MicPermission> => {
    if (started.current) return Promise.resolve('granted');
    starting.current ??= begin().finally(() => {
      starting.current = null;
    });
    return starting.current;
  }, [begin]);

  useEffect(() => {
    void getRecordingPermissionsAsync().then((answer) =>
      setPermission(micPermission(answer)),
    );
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void getRecordingPermissionsAsync().then((answer) =>
          setPermission(micPermission(answer)),
        );
      } else {
        void stop();
      }
    });
    return () => subscription.remove();
  }, [stop]);

  // Leaving the screen discards the recording; the recorder itself is
  // released (and the microphone with it) by `useAudioRecorder`.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      stops.current += 1;
      if (limit.current) clearTimeout(limit.current);
      const uri = started.current?.uri;
      started.current = null;
      if (uri) discard({ uri });
    };
  }, []);

  return { permission, recording, start, stop, cancel };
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
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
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
