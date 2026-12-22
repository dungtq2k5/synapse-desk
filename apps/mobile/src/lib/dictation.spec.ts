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
jest.mock('expo-file-system', () => ({
  File: class {
    readonly path: string;
    constructor(path: string) {
      this.path = path;
    }
    get exists() {
      return !mockDeleted.includes(this.path);
    }
    delete() {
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
      recording: true,
    });
    expect(mockRecorder.record).toHaveBeenCalled();

    jest.advanceTimersByTime(12_000);
    await act(() => result.current.stop());
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(result.current.recording).toBe(false);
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
      recording: false,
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
    expect(result.current.recording).toBe(false);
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
    expect(result.current.recording).toBe(true);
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
    expect(result.current.recording).toBe(false);
  });

  it('a second tap while it starts joins the first, and records once', async () => {
    const { result } = await renderRecorder();
    await act(() =>
      Promise.all([result.current.start(), result.current.start()]),
    );
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1);
    expect(mockRecorder.record).toHaveBeenCalledTimes(1);
    expect(mockRecorder.stop).not.toHaveBeenCalled();
    expect(result.current.recording).toBe(true);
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
    expect(result.current.recording).toBe(false);
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it('records after Android’s prompt, which itself takes the app off the front', async () => {
    jest.mocked(requestRecordingPermissionsAsync).mockImplementationOnce(() => {
      appState('background');
      return Promise.resolve(allowed as never);
    });
    const { result } = await renderRecorder();
    await act(() => result.current.start());
    expect(result.current.recording).toBe(true);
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

  it('discards the recording when the screen goes away mid-recording', async () => {
    const { result, unmount, onRecorded } = await renderRecorder();
    await act(() => result.current.start());
    await unmount();
    expect(mockDeleted).toEqual(['file:///cache/recording-1.m4a']);
    jest.advanceTimersByTime(60_000);
    expect(onRecorded).not.toHaveBeenCalled();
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
});
