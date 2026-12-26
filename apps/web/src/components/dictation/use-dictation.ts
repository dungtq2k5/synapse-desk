'use client';

import { transcriptionsControllerTranscribeV1 } from '@synapsedesk/api-client';
import {
  DICTATION_LIMIT_MS,
  DOUBLE_PRESS_MS,
  insertDictation,
  overLimitAlert,
  TRANSCRIBE_TIMEOUT_MS,
  transcriptionAlert,
  type DictationAlert,
  RECORDING_NOT_STARTED,
} from '@synapsedesk/client-logic';
import {
  MAX_MESSAGE_CONTENT_LENGTH,
  type TranscriptionSurface,
} from '@synapsedesk/contracts';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import type { Recorder } from '@/lib/recorder';
import { useLeaveGuard } from '@/hooks/use-leave-guard';
import { announce } from '@/lib/toast';

/** Where a dictation is; the box is locked in all but `idle`. */
export type DictationPhase = 'idle' | 'recording' | 'transcribing';

/** An alert with what it is, so the right icon and variant go with it. */
export type ShownAlert = DictationAlert & { kind: 'mic' | 'failed' };

const MIC_OFF: ShownAlert = {
  kind: 'mic',
  title: 'Microphone access is off',
  text: 'To dictate, allow the microphone for this site in your browser’s settings. You can still type.',
  retry: false,
};
const NO_MIC: ShownAlert = {
  kind: 'mic',
  title: 'No microphone was found',
  text: 'Connect one and try again. You can still type.',
  retry: false,
};
const NOT_STARTED: ShownAlert = { kind: 'mic', ...RECORDING_NOT_STARTED };

/**
 * A microphone lost sooner than this after recording began gave nothing worth
 * transcribing: Chromium still answers a recording then, its header alone.
 */
const LOST_AT_ONCE_MS = 1_000;

/** Why recording didn't start: access refused, no microphone, or the rest. */
function startAlert(error: unknown): ShownAlert {
  const name = error instanceof DOMException ? error.name : null;
  if (name === 'NotAllowedError' || name === 'SecurityError') return MIC_OFF;
  return name === 'NotFoundError' ? NO_MIC : NOT_STARTED;
}

const noop = () => () => {};

/** Whether this browser can record at all; the mic isn't shown otherwise. */
export function useCanRecord(): boolean {
  return useSyncExternalStore(
    noop,
    () =>
      typeof MediaRecorder !== 'undefined' &&
      typeof navigator.mediaDevices?.getUserMedia === 'function',
    () => false,
  );
}

/**
 * One dictation into a box: record (60 s at most), transcribe, and put the
 * words at the caret, unsent. The recording is kept in memory for Try again
 * until it succeeds, another starts, the message is sent (`reset`), or the
 * box goes away; leaving the page meanwhile asks first. A microphone lost while recording ends it, and what was said is transcribed.
 * Nothing is announced while recording, since a screen reader's voice would be
 * recorded.
 *
 * `locked` is something else writing in the box (an AI draft): until it ends,
 * nothing records or inserts, and a kept recording stays for Try again.
 */
export function useDictation({
  surface,
  box,
  value,
  setValue,
  locked = false,
}: {
  surface: TranscriptionSurface;
  box: RefObject<HTMLTextAreaElement | null>;
  value: string;
  setValue: (value: string) => void;
  locked?: boolean;
}) {
  const [phase, showPhase] = useState<DictationPhase>('idle');
  // When the buttons last changed places.
  const moved = useRef(-Infinity);
  const [elapsed, setElapsed] = useState(0);
  const [alert, setAlert] = useState<ShownAlert | null>(null);
  const recorder = useRef<Recorder | null>(null);
  // When it began, on the clock nobody can set.
  const began = useRef(0);
  const request = useRef<AbortController | null>(null);
  const held = useRef<Blob | null>(null);
  const unplaced = useRef<string | null>(null);
  const touched = useRef(false);
  // The voice bar's button to press next, while it shows.
  const next = useRef<HTMLButtonElement | null>(null);
  // Bumped by every start and every way out, so whatever was still being waited
  // for (the permission prompt, a recording's last chunk) is dropped when it comes.
  const run = useRef(0);
  const caretAfter = useRef<number | null>(null);
  const latest = useRef(value);
  latest.current = value;

  const setPhase = (next: DictationPhase) => {
    moved.current = Date.now();
    showPhase(next);
  };

  // Leaving discards the recording and releases the microphone.
  useEffect(
    () => () => {
      run.current += 1;
      recorder.current?.cancel();
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  // Locked while the permission prompt is open: the answer comes too late.
  useEffect(() => {
    if (locked) run.current += 1;
  }, [locked]);

  // Leaving the page would lose the words.
  const guard = useLeaveGuard(phase !== 'idle');
  // Its dialog has the focus, and what ends behind it leaves it there.
  const leaving = useRef(false);
  leaving.current = guard.pending !== null;

  // Recording: the clock, and the stop at the limit.
  useEffect(() => {
    if (phase !== 'recording') return;
    const started = Date.now();
    const tick = globalThis.setInterval(
      () => setElapsed(Date.now() - started),
      250,
    );
    const limit = globalThis.setTimeout(() => void stop(), DICTATION_LIMIT_MS);
    return () => {
      globalThis.clearInterval(tick);
      globalThis.clearTimeout(limit);
    };
    // `stop` reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // The caret after the new words, once they are in the box.
  useEffect(() => {
    const at = caretAfter.current;
    if (at === null || !box.current) return;
    caretAfter.current = null;
    if (!leaving.current) box.current.focus();
    box.current.setSelectionRange(at, at);
  });

  // "Microphone access is off" goes once the microphone is allowed.
  useEffect(() => {
    if (alert !== MIC_OFF || !navigator.permissions) return;
    let status: PermissionStatus | null = null;
    const watch = () => status?.state === 'granted' && setAlert(null);
    navigator.permissions
      .query({ name: 'microphone' })
      .then((found) => {
        status = found;
        status.addEventListener('change', watch);
      })
      .catch(() => {
        // The browser can't say; the alert goes on the next press.
      });
    return () => status?.removeEventListener('change', watch);
  }, [alert]);

  const focusBox = () => {
    const element = box.current;
    if (!element) return;
    // Never focused: its caret is the end, where the words would go.
    if (!touched.current) {
      element.setSelectionRange(element.value.length, element.value.length);
    }
    if (!leaving.current) element.focus();
  };

  const place = (words: string) => {
    const element = box.current;
    const caret =
      touched.current && element
        ? { start: element.selectionStart, end: element.selectionEnd }
        : null;
    const placed = insertDictation(
      latest.current,
      caret,
      words,
      MAX_MESSAGE_CONTENT_LENGTH,
    );
    setPhase('idle');
    if (!placed) {
      unplaced.current = words;
      setAlert({
        kind: 'failed',
        ...overLimitAlert(MAX_MESSAGE_CONTENT_LENGTH),
      });
      focusBox();
      return;
    }
    unplaced.current = null;
    held.current = null;
    caretAfter.current = placed.caret;
    setValue(placed.value);
    announce('Text added. Review it before sending.');
  };

  const transcribe = async (audio: Blob) => {
    setPhase('transcribing');
    const controller = new AbortController();
    request.current = controller;
    const timeout = globalThis.setTimeout(
      () => controller.abort(new DOMException('No answer', 'TimeoutError')),
      TRANSCRIBE_TIMEOUT_MS,
    );
    try {
      const answer = await transcriptionsControllerTranscribeV1(
        { audio, surface },
        { signal: controller.signal },
      );
      place(answer.data.text);
    } catch (error) {
      // Canceled: the person already moved on.
      if (request.current !== controller) return;
      setPhase('idle');
      setAlert({ kind: 'failed', ...transcriptionAlert(error) });
      focusBox();
    } finally {
      globalThis.clearTimeout(timeout);
      if (request.current === controller) request.current = null;
    }
  };

  const start = async () => {
    run.current += 1;
    const mine = run.current;
    setAlert(null);
    held.current = null;
    unplaced.current = null;
    try {
      const { startRecorder } = await import('@/lib/recorder');
      const started = await startRecorder(lost);
      if (run.current !== mine) return started.cancel();
      recorder.current = started;
      began.current = performance.now();
    } catch (error) {
      if (run.current !== mine) return;
      setAlert(startAlert(error));
      return;
    }
    setElapsed(0);
    setPhase('recording');
  };

  const notStarted = () => {
    setPhase('idle');
    setAlert(NOT_STARTED);
    focusBox();
  };

  /** The microphone went while recording. */
  function lost() {
    if (performance.now() - began.current >= LOST_AT_ONCE_MS)
      return void stop();
    run.current += 1;
    recorder.current?.cancel();
    recorder.current = null;
    notStarted();
  }

  async function stop() {
    const current = recorder.current;
    if (!current) return;
    recorder.current = null;
    const mine = run.current;
    announce('Transcribing…');
    setPhase('transcribing');
    const audio = await current.stop();
    if (run.current !== mine) return;
    // The microphone was lost before it gave anything.
    if (audio.size === 0) return notStarted();
    held.current = audio;
    await transcribe(audio);
  }

  const cancel = () => {
    run.current += 1;
    recorder.current?.cancel();
    recorder.current = null;
    request.current?.abort();
    request.current = null;
    held.current = null;
    setPhase('idle');
    focusBox();
  };

  const retry = () => {
    if (locked) return;
    setAlert(null);
    if (unplaced.current !== null) return place(unplaced.current);
    if (held.current) void transcribe(held.current);
  };

  const level = useCallback(() => recorder.current?.level() ?? -Infinity, []);

  return {
    phase,
    /** Recording or transcribing: the box is locked and the voice bar shows. */
    active: phase !== 'idle',
    elapsed,
    /** The voice's level now, in dBFS, for the wave. */
    level,
    alert,
    locked,
    /** The buttons just changed places, so a press isn't meant for the new ones. */
    // `abs`: a clock set back meanwhile would otherwise hold every press.
    settling: () => Math.abs(Date.now() - moved.current) < DOUBLE_PRESS_MS,
    start: () => void start(),
    stop: () => void stop(),
    cancel,
    /** A link was pressed meanwhile, and waits for `stay` or `discard`. */
    leaving: leaving.current,
    stay: guard.stay,
    /** The voice bar's button to press next, or none once the bar goes. */
    setNext: (button: HTMLButtonElement | null) => {
      next.current = button;
    },
    /** The dialog closed: back to the link, or to the dictation if it's gone. */
    onLeaveClosed: (event: Event) => {
      if (!guard.linkGone()) return;
      event.preventDefault();
      if (next.current) next.current.focus();
      else focusBox();
    },
    discard: () => {
      // Before the page goes: its going can wait on the next one's load.
      if (phase !== 'idle') cancel();
      guard.leave();
    },
    retry,
    /** The message was sent: its alert and kept recording go. */
    reset: () => {
      run.current += 1;
      setAlert(null);
      held.current = null;
      unplaced.current = null;
    },
    /** For the box: once focused, the words go at its caret. */
    onFocus: () => {
      touched.current = true;
    },
  };
}

/** What {@link useDictation} hands the mic, the voice bar and the alert. */
export type Dictation = ReturnType<typeof useDictation>;
