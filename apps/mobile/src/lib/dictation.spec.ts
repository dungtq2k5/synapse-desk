import { act, renderHook } from '@testing-library/react-native';
import { ApiError, setDefaultFetcher } from '@synapsedesk/api-client';
import {
  TranscriptionErrorCode,
  TranscriptionSurface,
} from '@synapsedesk/contracts';
import {
  getRecordingPermissionsAsync,
  PermissionStatus,
  requestRecordingPermissionsAsync,
} from 'expo-audio';
import { AppState, type AppStateStatus } from 'react-native';
import {
  discard,
  discardLeftovers,
  micPermission,
  RECORDING_OPTIONS,
  transcribe,
  useRecorder,
} from './dictation';

const mockRecorder = {
  uri: null as string | null,
  prepareToRecordAsync: jest.fn(() => {
    mockRecorder.uri = 'file:///cache/recording-1.m4a';
    return Promise.resolve();
  }),
  record: jest.fn(),
  stop: jest.fn(() => Promise.resolve()),
  getStatus: jest.fn<{ metering?: number }, []>(() => ({ metering: -23 })),
};
jest.mock('expo-audio', () => ({
  ...jest.requireActual<object>('expo-audio/build/RecordingConstants'),
  PermissionStatus:
    jest.requireActual<Record<string, unknown>>('expo-modules-core')
      .PermissionStatus,
  useAudioRecorder: () => mockRecorder,
  getRecordingPermissionsAsync: jest.fn(),
  requestRecordingPermissionsAsync: jest.fn(),
}));

/** The files deleted, by uri. */
const mockDeleted: string[] = [];
/** What's in the recorder's folder, or null when there is none. */
let mockFolder: string[] | null = null;
jest.mock('expo-file-system', () => ({
  Paths: { cache: 'cache' },
  Directory: class {
    readonly path: string;
    constructor(...parts: string[]) {
      this.path = parts.join('/');
    }
    get exists() {
      return this.path === 'cache/Audio' && mockFolder !== null;
    }
    list() {
      if (!mockFolder) throw new Error('No such folder');
      return mockFolder.map((name) => ({
        name,
        delete: () => mockDeleted.push(name),
      }));
    }
  },
  File: class {
    readonly path: string;
    constructor(path: string) {
      this.path = path;
    }
    get exists() {
      return !mockDeleted.includes(this.path);
    }
    delete() {
      if (!this.exists) throw new Error('No such file');
      mockDeleted.push(this.path);
    }
    bytes() {
      return Promise.resolve(new TextEncoder().encode(`bytes of ${this.path}`));
    }
  },
}));

const allowed = { status: 'granted', granted: true, canAskAgain: true };
const refused = { status: 'denied', granted: false, canAskAgain: true };
const blocked = { status: 'denied', granted: false, canAskAgain: false };
const answer = (value: object) =>
  jest
    .mocked(requestRecordingPermissionsAsync)
    .mockResolvedValue(value as never);

let appState: (state: AppStateStatus) => void = () => undefined;

beforeEach(() => {
  jest.useFakeTimers();
  mockRecorder.uri = null;
  mockDeleted.length = 0;
  mockFolder = null;
  jest
    .mocked(getRecordingPermissionsAsync)
    .mockResolvedValue({ ...refused, status: 'undetermined' } as never);
  answer(allowed);
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
    appState = listener;
    return { remove: jest.fn() };
  });
});

afterEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

async function renderRecorder() {
  const onRecorded = jest.fn();
  const view = await renderHook(() => useRecorder(onRecorded));
  return { ...view, onRecorded };
}

describe('micPermission', () => {
  it('reads Android’s answer: allowed, not asked, refused, or refused for good', () => {
    expect(
      micPermission({ status: PermissionStatus.GRANTED, canAskAgain: true }),
    ).toBe('granted');
    expect(
      micPermission({
        status: PermissionStatus.UNDETERMINED,
        canAskAgain: true,
      }),
    ).toBe('undetermined');
    expect(
      micPermission({ status: PermissionStatus.DENIED, canAskAgain: true }),
    ).toBe('denied');
    expect(
      micPermission({ status: PermissionStatus.DENIED, canAskAgain: false }),
    ).toBe('blocked');
  });
});

describe('RECORDING_OPTIONS', () => {
  it('records AAC in MPEG-4, mono, at 64 kbps or less', () => {
    expect(RECORDING_OPTIONS).toMatchObject({
      extension: '.m4a',
      numberOfChannels: 1,
      android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
    });
    expect(RECORDING_OPTIONS.bitRate).toBeLessThanOrEqual(64_000);
  });
});

describe('useRecorder', () => {
  it('reads whether it may record when it mounts', async () => {
    jest
      .mocked(getRecordingPermissionsAsync)
      .mockResolvedValue(blocked as never);
    const { result } = await renderRecorder();
    expect(result.current.permission).toBe('blocked');
  });

  it('records once allowed, and Stop hands the recording over', async () => {
    const { result, onRecorded } = await renderRecorder();
    await act(async () => {
      expect(await result.current.start()).toBe('granted');
    });
    expect(result.current).toMatchObject({
      permission: 'granted',
      state: 'recording',
    });
    expect(mockRecorder.record).toHaveBeenCalled();

    jest.advanceTimersByTime(12_000);
    await act(() => result.current.stop());
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('idle');
    expect(onRecorded).toHaveBeenCalledWith({
      uri: 'file:///cache/recording-1.m4a',
      durationMs: 12_000,
    });
    expect(mockDeleted).toEqual([]);
  });

  it.each([
    ['refused', refused, 'denied'],
    ['refused for good', blocked, 'blocked'],
  ])('doesn’t record when %s, and says which', async (_, permission, state) => {
    answer(permission);
    const { result } = await renderRecorder();
    await act(async () => {
      expect(await result.current.start()).toBe(state);
    });
    expect(result.current).toMatchObject({
      permission: state,
      state: 'idle',
    });
    expect(mockRecorder.prepareToRecordAsync).not.toHaveBeenCalled();
  });

  it('Cancel stops the microphone and deletes the recording, handing nothing over', async () => {
    const { result, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await act(() => result.current.cancel());
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
    expect(onRecorded).not.toHaveBeenCalled();
    expect(result.current.state).toBe('idle');
  });

  it('stops by itself at a minute and hands the recording over', async () => {
    const { result, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await act(() => jest.advanceTimersByTimeAsync(59_999));
    expect(onRecorded).not.toHaveBeenCalled();
    await act(() => jest.advanceTimersByTimeAsync(1));
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(onRecorded).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 60_000 }),
    );
  });

  it('a SECOND recording has its own minute', async () => {
    const { result, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await act(() => jest.advanceTimersByTimeAsync(10_000));
    await act(() => result.current.stop());
    await act(() => result.current.start());
    await act(() => jest.advanceTimersByTimeAsync(59_999));
    expect(onRecorded).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('recording');
  });

  it('stops when the app leaves the front (a phone call too) and hands over what there is', async () => {
    const { result, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    jest.advanceTimersByTime(5_000);
    await act(() => {
      appState('background');
      return jest.advanceTimersByTimeAsync(0);
    });
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(onRecorded).toHaveBeenCalledWith(
      expect.objectContaining({ durationMs: 5_000 }),
    );
    // The minute's timer went with it.
    await act(() => jest.advanceTimersByTimeAsync(60_000));
    expect(onRecorded).toHaveBeenCalledTimes(1);
  });

  it('reads the permission again when the app returns to the front', async () => {
    answer(blocked);
    const { result } = await renderRecorder();
    await act(() => result.current.start());
    expect(result.current.permission).toBe('blocked');
    jest
      .mocked(getRecordingPermissionsAsync)
      .mockResolvedValue(allowed as never);
    await act(() => {
      appState('active');
      return jest.advanceTimersByTimeAsync(0);
    });
    expect(result.current.permission).toBe('granted');
  });

  it('lets the microphone go when it can’t start, and says why', async () => {
    mockRecorder.prepareToRecordAsync.mockRejectedValueOnce(
      new Error('Microphone in use'),
    );
    const { result } = await renderRecorder();
    await act(async () => {
      await expect(result.current.start()).rejects.toThrow('Microphone in use');
    });
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('idle');
  });

  it('a second tap while it starts joins the first, and records once', async () => {
    const { result } = await renderRecorder();
    await act(() =>
      Promise.all([result.current.start(), result.current.start()]),
    );
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1);
    expect(mockRecorder.record).toHaveBeenCalledTimes(1);
    expect(mockRecorder.stop).not.toHaveBeenCalled();
    expect(result.current.state).toBe('recording');
  });

  /** A prepare that ends when the answer is called. */
  const slowPrepare = () => {
    let ready: () => void = () => undefined;
    mockRecorder.prepareToRecordAsync.mockImplementationOnce(() => {
      mockRecorder.uri = 'file:///cache/recording-1.m4a';
      return new Promise((done) => (ready = done));
    });
    return () => ready();
  };

  it('never records when Cancel lands BEFORE the microphone is ready', async () => {
    const ready = slowPrepare();
    const { result, onRecorded } = await renderRecorder();
    await act(async () => {
      const starting = result.current.start();
      await jest.advanceTimersByTimeAsync(0);
      await result.current.cancel();
      ready();
      await starting;
    });
    expect(mockRecorder.record).not.toHaveBeenCalled();
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
    expect(result.current.state).toBe('idle');
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it('records after Android’s prompt, which itself takes the app off the front', async () => {
    jest
      .mocked(requestRecordingPermissionsAsync)
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        appState('background');
        return allowed as never;
      });
    const { result } = await renderRecorder();
    await act(() => result.current.start());
    expect(result.current.state).toBe('recording');
  });

  it('hands nothing over when the screen goes away while it stops', async () => {
    let stopped: () => void = () => undefined;
    mockRecorder.stop.mockImplementationOnce(
      () => new Promise((done) => (stopped = done)),
    );
    const { result, unmount, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    let stopping: Promise<void> | undefined;
    await act(() => {
      stopping = result.current.stop();
    });
    await unmount();
    stopped();
    await stopping;
    expect(onRecorded).not.toHaveBeenCalled();
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
  });

  it.each([
    [
      'throws',
      () => Promise.reject<undefined>(new Error('stop failed')),
      'Stopping the recorder failed',
    ],
    [
      'answers no file',
      () => Promise.resolve({ isRecording: false } as never),
      'The recording could not be finished',
    ],
  ])('hands over null when the stop %s, and lets go', async (_, end, said) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockRecorder.stop.mockImplementationOnce(end);
    const { result, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await act(() => result.current.stop());
    expect(onRecorded.mock.calls).toEqual([[null]]);
    expect(result.current.state).toBe('idle');
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
    expect(warn.mock.calls[0]?.[0]).toBe(said);
    warn.mockRestore();
  });

  /** A stop that ends when the answer is called. */
  const slowStop = () => {
    let ended: () => void = () => undefined;
    mockRecorder.stop.mockImplementationOnce(
      () => new Promise<void>((done) => (ended = done)),
    );
    return () => ended();
  };

  it('is stopping until the file is complete, whatever else stops it MEANWHILE', async () => {
    const ended = slowStop();
    const { result, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await act(() => {
      void result.current.stop();
      appState('background');
    });
    expect(result.current.state).toBe('stopping');
    expect(onRecorded).not.toHaveBeenCalled();
    await act(async () => {
      ended();
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(onRecorded).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('idle');
  });

  it('Cancel while it stops hands nothing over', async () => {
    const ended = slowStop();
    const { result, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await act(async () => {
      const stopping = result.current.stop();
      await result.current.cancel();
      ended();
      await stopping;
    });
    expect(onRecorded).not.toHaveBeenCalled();
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
    expect(result.current.state).toBe('idle');
  });

  it('never records when it’s let go while Android’s prompt is open', async () => {
    let allow: (value: never) => void = () => undefined;
    jest
      .mocked(requestRecordingPermissionsAsync)
      .mockReturnValueOnce(new Promise((done) => (allow = done)));
    const { result } = await renderRecorder();
    await act(async () => {
      const starting = result.current.start();
      await result.current.cancel();
      allow(allowed as never);
      await starting;
    });
    expect(mockRecorder.prepareToRecordAsync).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      permission: 'granted',
      state: 'idle',
    });
  });

  it('never records when the app leaves the front BEFORE the microphone is ready', async () => {
    const ready = slowPrepare();
    const { result } = await renderRecorder();
    await act(async () => {
      const starting = result.current.start();
      await jest.advanceTimersByTimeAsync(0);
      appState('background');
      ready();
      await starting;
    });
    expect(mockRecorder.record).not.toHaveBeenCalled();
    expect(result.current.state).toBe('idle');
  });

  it('a start after one that was called off waits for it, then records', async () => {
    const ready = slowPrepare();
    const { result } = await renderRecorder();
    await act(async () => {
      const first = result.current.start();
      await jest.advanceTimersByTimeAsync(0);
      await result.current.cancel();
      const second = result.current.start();
      await jest.advanceTimersByTimeAsync(0);
      expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1);
      ready();
      await Promise.all([first, second]);
    });
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(2);
    expect(mockRecorder.record).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('recording');
  });

  it('hands the recording to the LATEST callback', async () => {
    const first = jest.fn();
    const second = jest.fn();
    const { result, rerender } = await renderHook(
      ({ done }: { done: jest.Mock }) => useRecorder(done),
      { initialProps: { done: first } },
    );
    await act(() => result.current.start());
    await rerender({ done: second });
    await act(() => result.current.stop());
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('reads the voice’s level, silent when the recorder has none', async () => {
    expect(RECORDING_OPTIONS.isMeteringEnabled).toBe(true);
    const { result } = await renderRecorder();
    expect(result.current.level()).toBe(-23);
    mockRecorder.getStatus.mockReturnValueOnce({});
    expect(result.current.level()).toBe(-Infinity);
  });

  it('a tap while it records changes nothing', async () => {
    const { result } = await renderRecorder();
    await act(() => result.current.start());
    await act(async () => {
      expect(await result.current.start()).toBe('granted');
    });
    expect(mockRecorder.record).toHaveBeenCalledTimes(1);
  });

  it('can’t start without a file to record into', async () => {
    mockRecorder.prepareToRecordAsync.mockResolvedValueOnce(undefined);
    const { result } = await renderRecorder();
    await act(async () => {
      await expect(result.current.start()).rejects.toThrow(
        'The recorder has no file',
      );
    });
    expect(result.current.state).toBe('idle');
  });

  it('a start called off that then FAILS says nothing', async () => {
    let fail: (error: Error) => void = () => undefined;
    mockRecorder.prepareToRecordAsync.mockReturnValueOnce(
      new Promise((_, no) => (fail = no)),
    );
    const { result } = await renderRecorder();
    await act(async () => {
      const starting = result.current.start();
      await jest.advanceTimersByTimeAsync(0);
      await result.current.cancel();
      fail(new Error('Microphone in use'));
      await expect(starting).resolves.toBe('granted');
    });
  });

  it('stops listening when the screen goes away', async () => {
    const remove = jest.fn();
    jest.mocked(AppState.addEventListener).mockReturnValue({ remove });
    const { unmount } = await renderRecorder();
    await unmount();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('discards the recording when the screen goes away mid-recording', async () => {
    const { result, unmount, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await unmount();
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
    jest.advanceTimersByTime(60_000);
    expect(onRecorded).not.toHaveBeenCalled();
  });
});

describe('discard', () => {
  it('deletes a recording once; one already gone is fine', () => {
    discard({ uri: 'file:///cache/recording-1.m4a' });
    discard({ uri: 'file:///cache/recording-1.m4a' });
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
  });
});

describe('discardLeftovers', () => {
  it('deletes the recordings a killed run left, and nothing else', () => {
    mockFolder = [
      'recording-a1.m4a',
      'song.m4a',
      'recording-b2.m4a',
      'my-recording-c3.m4a',
      'recording-d4.m4a.part',
    ];
    discardLeftovers();
    expect(mockDeleted).toEqual(['recording-a1.m4a', 'recording-b2.m4a']);
  });

  it('does nothing before anything was ever recorded', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    discardLeftovers();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    expect(mockDeleted).toEqual([]);
  });

  it('never keeps the app from starting', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockFolder = ['recording-a1.m4a'];
    jest.spyOn(mockDeleted, 'push').mockImplementationOnce(() => {
      throw new Error('denied');
    });
    expect(discardLeftovers).not.toThrow();
    expect(warn.mock.calls[0]?.[0]).toBe('Deleting leftover recordings failed');
    warn.mockRestore();
  });
});

describe('transcribe', () => {
  // The phone's FormData and the encoder behind its fetch, which is Expo's:
  // it decides which parts can be sent at all.
  const nodeFormData = globalThis.FormData;
  const { installFormDataPatch } = jest.requireActual<{
    installFormDataPatch: (form: unknown) => typeof FormData;
  }>('expo/src/winter/FormData');
  const { convertFormDataAsync } = jest.requireActual<{
    convertFormDataAsync: (
      form: unknown,
      boundary: string,
    ) => Promise<{ body: Uint8Array }>;
  }>('expo/src/winter/fetch/convertFormData');
  beforeAll(() => {
    globalThis.FormData = installFormDataPatch(
      jest.requireActual<{ default: unknown }>(
        'react-native/Libraries/Network/FormData',
      ).default,
    );
  });
  afterAll(() => {
    globalThis.FormData = nodeFormData;
  });

  const mockFetch = jest.fn();
  setDefaultFetcher((url, init) => mockFetch(url, init));
  const recording = { uri: 'file:///cache/recording-1.m4a' };

  it('posts the recording and the surface as multipart, and answers the text', async () => {
    mockFetch.mockResolvedValue({
      data: { text: 'Hello there', language: 'en', durationMs: 1200 },
    });
    await expect(
      transcribe(recording, TranscriptionSurface.ASK),
    ).resolves.toEqual({
      text: 'Hello there',
      language: 'en',
      durationMs: 1200,
    });
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/transcriptions');
    expect(init.method).toBe('POST');
    const { body } = await convertFormDataAsync(init.body, 'edge');
    expect(new TextDecoder().decode(body)).toBe(
      [
        '--edge',
        'content-disposition: form-data; name="audio"; filename="recording.m4a"',
        'content-type: audio/mp4',
        '',
        `bytes of ${recording.uri}`,
        '--edge',
        'content-disposition: form-data; name="surface"',
        '',
        'ASK',
        '--edge--',
        '',
      ].join('\r\n'),
    );
  });

  it('throws the gateway’s refusal with its code', async () => {
    mockFetch.mockRejectedValue(
      new ApiError(422, {
        error: 'No speech was heard!',
        details: { code: TranscriptionErrorCode.NO_SPEECH },
      }),
    );
    const failure = transcribe(recording, TranscriptionSurface.TICKET_REPLY);
    await expect(failure).rejects.toBeInstanceOf(ApiError);
    await expect(failure).rejects.toMatchObject({
      status: 422,
      details: { code: 'NO_SPEECH' },
    });
  });

  /** A fetch that only ends when its signal aborts. */
  const hang = () =>
    mockFetch.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_, fail) =>
          init.signal?.addEventListener('abort', () =>
            fail(new Error('Aborted')),
          ),
        ),
    );

  it('gives up after 50 seconds', async () => {
    hang();
    const failure = transcribe(recording, TranscriptionSurface.ASK);
    jest.advanceTimersByTime(49_999);
    const settled = jest.fn();
    failure.catch(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await expect(failure).rejects.toThrow('Aborted');
  });

  it('Cancel aborts it at once', async () => {
    hang();
    const controller = new AbortController();
    const failure = transcribe(
      recording,
      TranscriptionSurface.ASK,
      controller.signal,
    );
    controller.abort();
    await expect(failure).rejects.toThrow('Aborted');
  });

  it('is aborted from the start when it was canceled BEFORE it began', () => {
    hang();
    const controller = new AbortController();
    controller.abort();
    void transcribe(
      recording,
      TranscriptionSurface.ASK,
      controller.signal,
    ).catch(() => undefined);
    const [, init] = mockFetch.mock.calls.at(-1) as [string, RequestInit];
    expect(init.signal?.aborted).toBe(true);
  });

  it('leaves no timer once it’s answered', async () => {
    mockFetch.mockResolvedValue({ data: { text: 'Hi' } });
    await transcribe(recording, TranscriptionSurface.ASK);
    expect(jest.getTimerCount()).toBe(0);
  });
});
