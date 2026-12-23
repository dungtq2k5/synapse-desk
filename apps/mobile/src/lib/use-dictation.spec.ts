import { act, renderHook } from '@testing-library/react-native';
import { ApiError, setDefaultFetcher } from '@synapsedesk/api-client';
import { DICTATION_LIMIT_MS, DOUBLE_PRESS_MS } from '@synapsedesk/client-logic';
import { TranscriptionSurface } from '@synapsedesk/contracts';
import * as audio from 'expo-audio';
import { useState } from 'react';
import {
  AccessibilityInfo,
  AppState,
  Keyboard,
  type AppStateStatus,
} from 'react-native';
import { useDictation } from './use-dictation';

/** What hiding the screen runs, without unmounting it, and showing it again. */
let mockLeave: () => void = () => undefined;
let mockReturn: () => void = () => undefined;
/** The navigator the screen is in: the app's tabs, or the stack over them. */
let mockNavigator = 'tab';
const mockNavigation = { getState: () => ({ type: mockNavigator }) };
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useFocusEffect: (effect: () => () => void) => {
    jest.requireActual<typeof import('react')>('react').useEffect(() => {
      mockReturn = () => (mockLeave = effect());
      mockReturn();
      return () => mockLeave();
    }, [effect]);
  },
}));

const mockDeleted: string[] = [];
jest.mock('expo-file-system', () => ({
  File: class {
    readonly exists = true;
    readonly path: string;
    constructor(path: string) {
      this.path = path;
    }
    delete() {
      mockDeleted.push(this.path);
    }
  },
}));

const { mockRecorder } = audio as unknown as {
  mockRecorder: Record<
    'prepareToRecordAsync' | 'record' | 'stop',
    jest.Mock<Promise<unknown>>
  >;
};
const ask = jest.mocked(audio.requestRecordingPermissionsAsync);
const read = jest.mocked(audio.getRecordingPermissionsAsync);
const RECORDING = 'file:///cache/Audio/recording-1.m4a';
const refused = { status: 'denied', granted: false, canAskAgain: true };
const allowed = { status: 'granted', granted: true, canAskAgain: true };

const mockFetch = jest.fn();
setDefaultFetcher((url, init) => mockFetch(url, init));
const heard = (text: string) =>
  mockFetch.mockResolvedValueOnce({ data: { text } });
const refuses = (status: number, error: string, code?: string) =>
  mockFetch.mockRejectedValueOnce(
    new ApiError(status, { error, details: code ? { code } : undefined }),
  );

const FAILED = 'Couldn’t turn your recording into text';
let appState: (state: AppStateStatus) => void = () => undefined;
let announce: jest.SpyInstance;
let keyboardUp: jest.SpyInstance;
let reader: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  mockNavigator = 'tab';
  mockDeleted.length = 0;
  mockFetch.mockReset();
  announce = jest
    .spyOn(AccessibilityInfo, 'announceForAccessibility')
    .mockImplementation(() => undefined);
  reader = jest
    .spyOn(AccessibilityInfo, 'sendAccessibilityEvent')
    .mockImplementation(() => undefined);
  keyboardUp = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(false);
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
    appState = listener;
    return { remove: jest.fn() };
  });
});

afterEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

/** A box holding `initial`, dictated into. */
async function renderBox(initial = '') {
  const box = { focus: jest.fn(), setSelection: jest.fn() };
  const ref = { current: box as never };
  const view = await renderHook(
    ({ locked }: { locked?: boolean }) => {
      const [value, setValue] = useState(initial);
      const dictation = useDictation({
        surface: TranscriptionSurface.ASK,
        box: ref,
        value,
        setValue,
        locked,
      });
      return { value, setValue, dictation };
    },
    { initialProps: {} },
  );
  const settle = () => act(() => jest.advanceTimersByTimeAsync(0));
  const tap = async (what: 'start' | 'stop' | 'cancel' | 'retry') => {
    await act(() => view.result.current.dictation[what]());
    await settle();
  };
  const caret = (start: number, end = start) =>
    act(() =>
      view.result.current.dictation.input.onSelectionChange({
        nativeEvent: { selection: { start, end } },
      } as never),
    );
  return { ...view, box, tap, caret, settle, now: () => view.result.current };
}

describe('useDictation', () => {
  it('records, transcribes, and puts the words in the box, unsent', async () => {
    let answer: (value: unknown) => void = () => undefined;
    mockFetch.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const { now, tap, settle, box } = await renderBox();
    expect(now().dictation).toMatchObject({ phase: 'idle', active: false });

    await tap('start');
    expect(now().dictation).toMatchObject({ phase: 'recording', active: true });
    // A screen reader's voice would be recorded.
    expect(announce).not.toHaveBeenCalled();

    await tap('stop');
    expect(now().dictation).toMatchObject({
      phase: 'transcribing',
      active: true,
    });
    expect(announce.mock.calls).toEqual([['Transcribing…']]);

    answer({ data: { text: ' Hello there. ' } });
    await settle();
    expect(now()).toMatchObject({
      value: 'Hello there.',
      dictation: { phase: 'idle', active: false, alert: null },
    });
    expect(announce).toHaveBeenLastCalledWith(
      'Text added. Review it before sending.',
    );
    expect(box.setSelection).toHaveBeenCalledWith(12, 12);
    // The keyboard doesn't open by itself, and the recording is gone.
    expect(box.focus).not.toHaveBeenCalled();
    expect(mockDeleted).toEqual([RECORDING]);
  });

  it('the words go at the end of a box that was NEVER focused', async () => {
    heard('today');
    const { now, tap } = await renderBox('I need help');
    await tap('start');
    await tap('stop');
    expect(now().value).toBe('I need help today');
  });

  it('the words go at the caret, and the next ones after them', async () => {
    const { now, tap, caret, box } = await renderBox('Hi there');
    await caret(2);
    heard('Maya');
    await tap('start');
    await tap('stop');
    expect(now().value).toBe('Hi Maya there');
    expect(box.setSelection).toHaveBeenLastCalledWith(7, 7);
    heard('Chen');
    await tap('start');
    await tap('stop');
    expect(now().value).toBe('Hi Maya Chen there');
  });

  it('the words replace a selected range', async () => {
    heard('Maya');
    const { now, tap, caret } = await renderBox('Hi you there');
    await caret(3, 6);
    await tap('start');
    await tap('stop');
    expect(now().value).toBe('Hi Maya there');
  });

  it('a caret past a box emptied since goes to its end', async () => {
    heard('Hello');
    const { now, tap, caret } = await renderBox('Hi there');
    await caret(8);
    await act(() => now().setValue(''));
    await tap('start');
    await tap('stop');
    expect(now().value).toBe('Hello');
  });

  it('brings the keyboard back when it was up', async () => {
    keyboardUp.mockReturnValue(true);
    const { tap, box } = await renderBox();
    await tap('start');
    expect(box.focus).not.toHaveBeenCalled();
    await tap('cancel');
    expect(box.focus).toHaveBeenCalledTimes(1);
  });

  it('the screen reader goes back to the box when it unlocks, without the keyboard', async () => {
    let answer: (value: unknown) => void = () => undefined;
    mockFetch.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const { tap, settle, box } = await renderBox();
    await tap('start');
    await tap('stop');
    expect(reader).not.toHaveBeenCalled();
    answer({ data: { text: 'Hello.' } });
    await settle();
    expect(reader.mock.calls).toEqual([[box, 'focus']]);
    expect(box.focus).not.toHaveBeenCalled();
  });

  it('the screen reader stays on the mic when recording can’t start', async () => {
    ask.mockResolvedValueOnce(refused as never);
    const { tap } = await renderBox();
    await tap('start');
    expect(reader).not.toHaveBeenCalled();
  });

  it('stops at a minute and transcribes', async () => {
    heard('A whole minute.');
    const { now, tap } = await renderBox();
    await tap('start');
    await act(() => jest.advanceTimersByTimeAsync(DICTATION_LIMIT_MS - 1));
    expect(now().dictation.phase).toBe('recording');
    await act(() => jest.advanceTimersByTimeAsync(1));
    expect(now().value).toBe('A whole minute.');
  });

  it('transcribes what there is when the app leaves the front', async () => {
    heard('Half a');
    const { now, tap, settle } = await renderBox();
    await tap('start');
    await act(() => appState('background'));
    await settle();
    expect(now().value).toBe('Half a');
  });

  it('says microphone access is off until it’s allowed', async () => {
    ask.mockResolvedValueOnce(refused as never);
    read.mockResolvedValue(refused as never);
    const { now, tap, settle } = await renderBox();
    await tap('start');
    expect(now().dictation).toMatchObject({
      phase: 'idle',
      alert: {
        kind: 'off',
        title: 'Microphone access is off',
        text: 'To dictate, allow the microphone in Android settings. You can still type.',
        retry: false,
      },
    });
    read.mockResolvedValue(allowed as never);
    await act(() => appState('active'));
    await settle();
    expect(now().dictation.alert).toBeNull();
  });

  it('says so when the microphone can’t start', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockRecorder.prepareToRecordAsync.mockRejectedValueOnce(new Error('busy'));
    const { now, tap } = await renderBox();
    await tap('start');
    expect(now().dictation).toMatchObject({
      phase: 'idle',
      alert: {
        kind: 'mic',
        title: 'Couldn’t start recording',
        text: 'Another app may be using the microphone. Close that app, then try again. You can still type.',
        retry: false,
      },
    });
    expect(warn.mock.calls[0]?.[0]).toBe('Recording did not start');
    warn.mockRestore();
  });

  it('says so when the recording is lost, with nothing to try again, and unlocks', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockRecorder.stop.mockRejectedValueOnce(new Error('stop failed'));
    const { now, tap } = await renderBox('Typed');
    await tap('start');
    await tap('stop');
    expect(now()).toMatchObject({
      value: 'Typed',
      dictation: {
        active: false,
        alert: {
          kind: 'failed',
          title: FAILED,
          text: 'The recording couldn’t be saved. Dictate it again. You can still type.',
          retry: false,
        },
      },
    });
    expect(mockFetch).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('is transcribing, the box locked, while the recording is still finishing', async () => {
    let ended: (file: object) => void = () => undefined;
    mockRecorder.stop.mockReturnValueOnce(
      new Promise((done) => (ended = done)),
    );
    heard('Done.');
    const { now, tap, settle } = await renderBox();
    await tap('start');
    await tap('stop');
    expect(mockFetch).not.toHaveBeenCalled();
    expect(now().dictation).toMatchObject({
      phase: 'transcribing',
      active: true,
    });
    ended({ url: 'recording-1.m4a' });
    await settle();
    expect(now().value).toBe('Done.');
  });

  it('Try again sends the SAME recording', async () => {
    refuses(503, 'Voice transcription is busy!', 'TRANSCRIPTION_BUSY');
    const { now, tap } = await renderBox();
    await tap('start');
    await tap('stop');
    expect(now().dictation).toMatchObject({
      phase: 'idle',
      alert: {
        kind: 'failed',
        title: FAILED,
        text: 'Voice transcription is busy!',
        retry: true,
      },
    });
    expect(mockDeleted).toEqual([]);

    heard('Second time.');
    await tap('retry');
    expect(now()).toMatchObject({
      value: 'Second time.',
      dictation: { alert: null },
    });
    expect(mockRecorder.record).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockDeleted).toEqual([RECORDING]);
  });

  it('keeps no recording in which nothing was heard', async () => {
    refuses(422, 'No speech was heard!', 'NO_SPEECH');
    const { now, tap } = await renderBox();
    await tap('start');
    await tap('stop');
    expect(now().dictation.alert).toMatchObject({
      text: 'No speech was heard!',
      retry: false,
    });
    expect(mockDeleted).toEqual([RECORDING]);
    await tap('retry');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('inserts nothing past the limit, and Try again adds the words once they fit', async () => {
    heard('too long');
    const { now, tap } = await renderBox('x'.repeat(19_995));
    await tap('start');
    await tap('stop');
    expect(now().value).toHaveLength(19_995);
    expect(now().dictation.alert).toMatchObject({
      kind: 'failed',
      title: 'Couldn’t add your words',
      retry: true,
    });
    await act(() => now().setValue('Shorter'));
    await tap('retry');
    expect(now()).toMatchObject({
      value: 'Shorter too long',
      dictation: { alert: null },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('a new recording replaces the one kept for Try again', async () => {
    refuses(502, "The recording couldn't be transcribed!");
    const { now, tap } = await renderBox();
    await tap('start');
    await tap('stop');
    await tap('start');
    expect(now().dictation.alert).toBeNull();
    expect(mockDeleted).toEqual([RECORDING]);
  });

  it('Cancel while transcribing aborts it and unlocks the box at once', async () => {
    let answer: (value: unknown) => void = () => undefined;
    mockFetch.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const { now, tap, settle } = await renderBox('Typed');
    await tap('start');
    await tap('stop');
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    await tap('cancel');
    expect(init.signal?.aborted).toBe(true);
    expect(now().dictation.active).toBe(false);
    expect(mockDeleted).toEqual([RECORDING]);
    // The answer was already on its way.
    answer({ data: { text: 'Late.' } });
    await settle();
    expect(now()).toMatchObject({ value: 'Typed', dictation: { alert: null } });
  });

  it('settles for 500 ms after EACH change of its buttons, and not before the first', async () => {
    mockFetch.mockReturnValueOnce(new Promise(() => undefined));
    const { now, tap } = await renderBox();
    const settles = async () => {
      expect(now().dictation.settling()).toBe(true);
      await act(() => jest.advanceTimersByTimeAsync(DOUBLE_PRESS_MS - 1));
      expect(now().dictation.settling()).toBe(true);
      await act(() => jest.advanceTimersByTimeAsync(1));
      expect(now().dictation.settling()).toBe(false);
    };
    expect(now().dictation.settling()).toBe(false);
    await tap('start');
    await settles();
    await tap('stop');
    expect(now().dictation.phase).toBe('transcribing');
    await settles();
    await tap('cancel');
    expect(now().dictation.phase).toBe('idle');
    await settles();
  });

  it('a phone clock set back holds no press', async () => {
    const { now, tap } = await renderBox();
    await tap('start');
    jest.setSystemTime(Date.now() - 3_600_000);
    expect(now().dictation.settling()).toBe(false);
  });

  it('a canceled transcription’s failure shows nothing', async () => {
    let fail: (error: Error) => void = () => undefined;
    mockFetch.mockReturnValueOnce(new Promise((_, no) => (fail = no)));
    const { now, tap, settle } = await renderBox();
    await tap('start');
    await tap('stop');
    await tap('cancel');
    fail(new Error('Aborted'));
    await settle();
    expect(now().dictation.alert).toBeNull();
  });

  it('leaving a screen outside the tabs discards the recording and lets the microphone go', async () => {
    mockNavigator = 'stack';
    keyboardUp.mockReturnValue(true);
    const { now, tap, settle, box } = await renderBox();
    await tap('start');
    await act(() => mockLeave());
    await settle();
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(mockDeleted).toEqual([RECORDING]);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(now().dictation).toMatchObject({ phase: 'idle', alert: null });
    // Not over the screen they went to.
    expect(box.focus).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it('another tab of the app transcribes what was said, there on return', async () => {
    keyboardUp.mockReturnValue(true);
    let answer: (value: unknown) => void = () => undefined;
    mockFetch.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const { now, tap, settle, box } = await renderBox('Hi');
    await tap('start');
    await act(() => mockLeave());
    await settle();
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(now().dictation.phase).toBe('transcribing');

    answer({ data: { text: 'there' } });
    await settle();
    expect(now()).toMatchObject({
      value: 'Hi there',
      dictation: { phase: 'idle', alert: null },
    });
    // Not over the tab they went to.
    expect(box.focus).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(announce.mock.calls).toEqual([['Transcribing…']]);
  });

  it('back on the tab BEFORE the words arrive, all is as if they never left', async () => {
    let answer: (value: unknown) => void = () => undefined;
    mockFetch.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const { now, tap, settle, box } = await renderBox();
    await tap('start');
    await tap('stop');
    await act(() => mockLeave());
    await act(() => mockReturn());
    await act(() => jest.advanceTimersByTimeAsync(DOUBLE_PRESS_MS));
    answer({ data: { text: 'Hello.' } });
    await settle();
    expect(now().value).toBe('Hello.');
    expect(reader.mock.calls).toEqual([[box, 'focus']]);
    expect(announce).toHaveBeenLastCalledWith(
      'Text added. Review it before sending.',
    );
    // A Cancel pressed as the words arrive isn't Send's.
    expect(now().dictation.settling()).toBe(true);
  });

  it('a failure behind another tab waits there, with Try again', async () => {
    refuses(503, 'Busy!', 'TRANSCRIPTION_UNAVAILABLE');
    const { now, tap, settle } = await renderBox();
    await tap('start');
    await act(() => mockLeave());
    await settle();
    expect(now().dictation.alert).toMatchObject({ title: FAILED });
    await act(() => mockReturn());
    expect(now().dictation.alert).toMatchObject({ title: FAILED });
    expect(mockDeleted).toEqual([]);
  });

  it('a tab that closes for good while transcribing aborts it, keeping nothing', async () => {
    mockFetch.mockReturnValueOnce(new Promise(() => undefined));
    const { tap, unmount } = await renderBox();
    await tap('start');
    await tap('stop');
    await unmount();
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.signal?.aborted).toBe(true);
    expect(mockDeleted).toEqual([RECORDING]);
  });

  it('three dictations in a row are all in the box, in order', async () => {
    const { now, tap } = await renderBox();
    for (const words of ['One.', 'Two.', 'Three.']) {
      heard(words);
      await tap('start');
      await tap('stop');
    }
    expect(now().value).toBe('One. Two. Three.');
  });

  /** Android's prompt, answered when the test says so. */
  const prompt = () => {
    let answer: (value: object) => void = () => undefined;
    ask.mockReturnValueOnce(
      new Promise((done) => (answer = done as typeof answer)),
    );
    return (value: object) => answer(value);
  };

  it.each([
    ['allowed', 'tab', allowed],
    ['refused', 'tab', refused],
    ['allowed', 'stack', allowed],
    ['refused', 'stack', refused],
  ])(
    'a prompt %s AFTER they left a %s screen records nothing and says nothing',
    async (_, navigator, value) => {
      mockNavigator = navigator;
      const answer = prompt();
      read.mockResolvedValue(refused as never);
      const { now, tap, settle } = await renderBox();
      await tap('start');
      await act(() => mockLeave());
      answer(value);
      await settle();
      expect(mockRecorder.record).not.toHaveBeenCalled();
      expect(now().dictation).toMatchObject({ phase: 'idle', alert: null });
      read.mockResolvedValue(allowed as never);
    },
  );

  it('a microphone that can’t be asked for AFTER they left says nothing', async () => {
    let fail: (error: Error) => void = () => undefined;
    ask.mockReturnValueOnce(new Promise((_, no) => (fail = no)));
    const { now, tap, settle } = await renderBox();
    await tap('start');
    await act(() => mockLeave());
    fail(new Error('gone'));
    await settle();
    expect(now().dictation.alert).toBeNull();
  });

  it('a prompt answered AFTER the box began sending records nothing', async () => {
    const answer = prompt();
    const { now, tap, settle, rerender } = await renderBox();
    await tap('start');
    await rerender({ locked: true });
    answer(allowed);
    await settle();
    expect(mockRecorder.record).not.toHaveBeenCalled();
    expect(now().dictation).toMatchObject({ phase: 'idle', locked: true });
  });

  it('Try again waits while the box is sending', async () => {
    refuses(502, "The recording couldn't be transcribed!");
    const { now, tap, rerender } = await renderBox();
    await tap('start');
    await tap('stop');
    await rerender({ locked: true });
    await tap('retry');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(now().dictation.alert).not.toBeNull();
  });
});
