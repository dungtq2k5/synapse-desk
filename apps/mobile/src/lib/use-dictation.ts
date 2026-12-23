import {
  DOUBLE_PRESS_MS,
  insertDictation,
  overLimitAlert,
  transcriptionAlert,
  type Caret,
  type DictationAlert,
} from '@synapsedesk/client-logic';
import {
  MAX_MESSAGE_CONTENT_LENGTH,
  type TranscriptionSurface,
} from '@synapsedesk/contracts';
import { useFocusEffect, useNavigation } from 'expo-router';
import {
  type ComponentRef,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  type TextInput,
  type TextInputSelectionChangeEvent,
} from 'react-native';
import { focusReader } from '@/lib/reader-focus';
import {
  discard,
  transcribe,
  useRecorder,
  type Recording,
} from '@/lib/dictation';

/** Where a dictation is; the box is locked in all but `idle`. */
export type DictationPhase = 'idle' | 'recording' | 'transcribing';

/**
 * An alert with what it is: the microphone isn't allowed (`off`), it couldn't
 * start (`mic`), or there are no words to show (`failed`).
 */
export type ShownAlert = DictationAlert & { kind: 'off' | 'mic' | 'failed' };

const MIC_OFF: ShownAlert = {
  kind: 'off',
  title: 'Microphone access is off',
  text: 'To dictate, allow the microphone in Android settings. You can still type.',
  retry: false,
};
const NOT_STARTED: ShownAlert = {
  kind: 'mic',
  title: 'Couldn’t start recording',
  text: 'Another app may be using the microphone. Close that app, then try again. You can still type.',
  retry: false,
};
const NOT_RECORDED: ShownAlert = {
  kind: 'failed',
  title: 'Couldn’t turn your recording into text',
  text: 'The recording couldn’t be saved. Dictate it again. You can still type.',
  retry: false,
};

/**
 * One dictation into a box: record (60 s at most), transcribe, and put the
 * words at the caret, unsent. The recording is kept for Try again until it
 * succeeds, another starts, the message is sent (`cancel`), or the screen is
 * left for good; behind another of the app's tabs it is transcribed, so the
 * words are there on return. Nothing is announced while recording, since a screen reader's voice
 * would be recorded.
 *
 * `locked` is the box sending its message: until it ends nothing records or
 * inserts, and a start under way is called off.
 *
 * @example
 * const dictation = useDictation({ surface, box, value, setValue, locked: busy });
 * <TextInput ref={box} editable={!busy && !dictation.active} {...dictation.input} />
 */
export function useDictation({
  surface,
  box,
  value,
  setValue,
  locked = false,
}: {
  surface: TranscriptionSurface;
  box: RefObject<ComponentRef<typeof TextInput> | null>;
  value: string;
  setValue: (value: string) => void;
  locked?: boolean;
}) {
  const [transcribing, setTranscribing] = useState(false);
  const [alert, setAlert] = useState<ShownAlert | null>(null);
  const request = useRef<AbortController | null>(null);
  const held = useRef<Recording | null>(null);
  // Words that didn't fit, for Try again.
  const unplaced = useRef<string | null>(null);
  // The box's caret, or null until it's first focused.
  const caret = useRef<Caret>(null);
  const caretAfter = useRef<number | null>(null);
  // Whether the keyboard was up when the dictation began: locking the box
  // hides it.
  const keyboard = useRef(false);
  // Whether the box was locked, so the screen reader returns to it.
  const locking = useRef(false);
  // Whether another screen is shown: this one then takes no focus.
  const away = useRef(false);
  // When the buttons last changed places.
  const moved = useRef(-Infinity);
  // Bumped when a start no longer counts: its late answer shows nothing.
  const turn = useRef(0);
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);

  const drop = useCallback(() => {
    if (held.current) discard(held.current);
    held.current = null;
    unplaced.current = null;
  }, []);

  const place = (words: string) => {
    const length = latest.current.length;
    const at = caret.current && {
      start: Math.min(caret.current.start, length),
      end: Math.min(caret.current.end, length),
    };
    const placed = insertDictation(
      latest.current,
      at,
      words,
      MAX_MESSAGE_CONTENT_LENGTH,
    );
    drop();
    if (!placed) {
      unplaced.current = words;
      setAlert({
        kind: 'failed',
        ...overLimitAlert(MAX_MESSAGE_CONTENT_LENGTH),
      });
      return;
    }
    caret.current = { start: placed.caret, end: placed.caret };
    caretAfter.current = placed.caret;
    setValue(placed.value);
    if (away.current) return;
    AccessibilityInfo.announceForAccessibility(
      'Text added. Review it before sending.',
    );
  };

  const send = async (recording: Recording) => {
    held.current = recording;
    setTranscribing(true);
    const controller = new AbortController();
    request.current = controller;
    try {
      const { text } = await transcribe(recording, surface, controller.signal);
      // Canceled as the answer came: the person already moved on.
      if (request.current !== controller) return;
      place(text);
    } catch (error) {
      if (request.current !== controller) return;
      const shown = transcriptionAlert(error);
      if (!shown.retry) drop();
      setAlert({ kind: 'failed', ...shown });
    }
    request.current = null;
    setTranscribing(false);
  };

  const mic = useRecorder((recording) => {
    if (!recording) {
      setAlert(NOT_RECORDED);
      return;
    }
    AccessibilityInfo.announceForAccessibility('Transcribing…');
    void send(recording);
  });
  const { cancel: letGo, start: record, leave } = mic;

  /** Ends the dictation wherever it is, keeping nothing of it. */
  const cancel = useCallback(() => {
    turn.current += 1;
    void letGo();
    request.current?.abort();
    request.current = null;
    drop();
    setTranscribing(false);
    setAlert(null);
  }, [letGo, drop]);

  // Gone for good: signed out, or its screen closed.
  useEffect(() => cancel, [cancel]);

  // One of the app's tabs is still there behind another one, or behind a
  // request opened over it, so what was said is transcribed into its box. Any
  // other screen is left by going back or to another request, which discards.
  const navigation = useNavigation();
  useFocusEffect(
    useCallback(() => {
      away.current = false;
      return () => {
        away.current = true;
        keyboard.current = false;
        if (navigation.getState()?.type !== 'tab') return cancel();
        turn.current += 1;
        void leave();
      };
    }, [navigation, cancel, leave]),
  );

  // Sending began while the microphone was starting.
  useEffect(() => {
    if (!locked) return;
    turn.current += 1;
    void letGo();
  }, [locked, letGo]);

  const start = async () => {
    turn.current += 1;
    const mine = turn.current;
    setAlert(null);
    drop();
    keyboard.current = Keyboard.isVisible();
    try {
      const allowed = await record();
      if (turn.current !== mine || allowed === 'granted') return;
      setAlert(MIC_OFF);
    } catch (error) {
      if (turn.current !== mine) return;
      console.warn('Recording did not start', error);
      setAlert(NOT_STARTED);
    }
  };

  const retry = () => {
    if (locked) return;
    setAlert(null);
    keyboard.current = Keyboard.isVisible();
    if (unplaced.current !== null) place(unplaced.current);
    else if (held.current) void send(held.current);
  };

  const phase: DictationPhase =
    mic.state === 'recording'
      ? 'recording'
      : mic.state === 'stopping' || transcribing
        ? 'transcribing'
        : 'idle';

  // Unlocked again: the screen reader goes to the box, and the keyboard comes
  // back if it was up.
  useEffect(() => {
    if (phase !== 'idle' || locking.current) moved.current = Date.now();
    if (phase !== 'idle') {
      locking.current = true;
      return;
    }
    if (locking.current && !away.current) focusReader(box.current);
    locking.current = false;
    if (!keyboard.current) return;
    keyboard.current = false;
    box.current?.focus();
  }, [phase, box]);

  // The caret goes after the new words, once they are in the box.
  useEffect(() => {
    const at = caretAfter.current;
    if (at === null || phase !== 'idle') return;
    caretAfter.current = null;
    box.current?.setSelection(at, at);
  }, [value, phase, box]);

  return {
    phase,
    /** Recording or transcribing: the box is locked and the voice bar shows. */
    active: phase !== 'idle',
    /** "Microphone access is off" goes once it's allowed. */
    alert: alert?.kind === 'off' && mic.permission === 'granted' ? null : alert,
    locked,
    /** The buttons just changed places, so a press isn't meant for the new ones. */
    // `abs`: a clock set back meanwhile would otherwise hold every press.
    settling: () => Math.abs(Date.now() - moved.current) < DOUBLE_PRESS_MS,
    start: () => void start(),
    stop: () => void mic.stop(),
    cancel,
    retry,
    /** The voice's level now, in dBFS, for the wave. */
    level: mic.level,
    /** For the box: the words go at its caret. */
    input: {
      onSelectionChange: ({ nativeEvent }: TextInputSelectionChangeEvent) => {
        caret.current = nativeEvent.selection;
      },
    },
  };
}

/** What {@link useDictation} hands the mic, the voice bar and the alert. */
export type Dictation = ReturnType<typeof useDictation>;
