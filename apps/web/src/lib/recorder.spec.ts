import { startRecorder } from './recorder';

/** The browser's recorder, driven by hand. */
class FakeRecorder {
  static last: FakeRecorder;
  static readonly isTypeSupported: (type: string) => boolean = () => true;
  mimeType = 'audio/webm';
  state = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(
    readonly stream: unknown,
    readonly options: MediaRecorderOptions,
  ) {
    FakeRecorder.last = this;
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.finish();
  }
  /** Its last chunk, then its word that there are no more. */
  finish() {
    this.ondataavailable?.({ data: new Blob(['voice']) });
    this.onstop?.();
  }
}

const getUserMedia = jest.fn(() =>
  Promise.resolve({ getTracks: () => [track] }),
);
const track = { stop: jest.fn(), onended: null as (() => void) | null };
const close = jest.fn(() => Promise.resolve());
/** What the audio node holds, oldest first. */
let heard = new Float32Array(0);
const resume = jest.fn(() => Promise.resolve());
class FakeContext {
  static state = 'running';
  sampleRate = 48_000;
  state = FakeContext.state;
  close = close;
  resume = resume;
  createMediaStreamSource = () => ({ connect: jest.fn() });
  createAnalyser = () => ({
    fftSize: 2048,
    getFloatTimeDomainData: (into: Float32Array) => {
      into.fill(0);
      into.set(heard.subarray(0, into.length));
    },
  });
}

const define = (target: object, name: string, value: unknown) =>
  Object.defineProperty(target, name, { configurable: true, value });

beforeEach(() => {
  heard = new Float32Array(0);
  FakeContext.state = 'running';
  track.onended = null;
  define(globalThis, 'MediaRecorder', FakeRecorder);
  define(globalThis, 'AudioContext', FakeContext);
  define(navigator, 'mediaDevices', {
    getUserMedia,
  });
});

afterEach(() => {
  jest.clearAllMocks();
});

const released = () => {
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
};

describe('startRecorder', () => {
  it('**asks for one channel, cleaned of echo and noise**, and records it at 48 kb/s', async () => {
    await startRecorder(jest.fn());
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    expect(FakeRecorder.last.options.audioBitsPerSecond).toBe(48_000);
  });

  it.each([
    [
      'Opus in WebM where the browser has it',
      () => true,
      'audio/webm;codecs=opus',
    ],
    [
      'AAC in MP4 for Safari',
      (type: string) => type === 'audio/mp4',
      'audio/mp4',
    ],
    ['the browser’s own choice when it has neither', () => false, undefined],
  ])('records %s', async (_, isTypeSupported, mimeType) => {
    define(
      globalThis,
      'MediaRecorder',
      class extends FakeRecorder {
        static readonly isTypeSupported = isTypeSupported;
      },
    );
    await startRecorder(jest.fn());
    expect(FakeRecorder.last.options.mimeType).toBe(mimeType);
  });

  describe('level', () => {
    /** At 48 kHz the audio node keeps 8,192 samples; 100 ms is the last 4,800. */
    const hold = (samples: [at: number, value: number][]) => {
      heard = new Float32Array(8_192);
      for (const [at, value] of samples) heard[at] = value;
    };

    it('**is the loudest peak, not an average**, above or below zero', async () => {
      const { level } = await startRecorder(jest.fn());
      hold([
        [5_000, 0.01],
        [6_000, -0.1],
        [7_000, 0.05],
      ]);
      expect(level()).toBeCloseTo(-20, 5);
    });

    it('**hears the last 100 ms only**', async () => {
      const { level } = await startRecorder(jest.fn());
      hold([
        [8_192 - 4_801, 1],
        [8_192 - 4_800, 0.1],
      ]);
      expect(level()).toBeCloseTo(-20, 5);
    });

    it('is minus infinity in silence', async () => {
      const { level } = await startRecorder(jest.fn());
      expect(level()).toBe(-Infinity);
    });
  });

  describe('**the wave never stops a recording**', () => {
    let warned: jest.SpyInstance;
    beforeEach(() => {
      warned = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
      warned.mockRestore();
    });

    const broken = (message: string) => () => {
      throw new Error(message);
    };
    it.each([
      [
        'no audio context',
        0,
        class {
          constructor() {
            broken('no context')();
          }
        },
      ],
      [
        'no analysis',
        1,
        class extends FakeContext {
          createAnalyser = broken('no analysis');
        },
      ],
      [
        'a stream it can’t read',
        1,
        class extends FakeContext {
          createMediaStreamSource = broken('no source');
        },
      ],
    ])('%s: it records, in silence', async (_, closed, context) => {
      define(globalThis, 'AudioContext', context);
      const { stop, level } = await startRecorder(jest.fn());

      expect(level()).toBe(-Infinity);
      expect((await stop()).size).toBe(5);
      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(closed);
      expect(warned).toHaveBeenCalledWith(
        'This recording has no wave',
        expect.any(Error),
      );
    });

    it('a suspended context is resumed, whether or not it can be', async () => {
      FakeContext.state = 'suspended';
      resume.mockRejectedValueOnce(new Error('not allowed'));
      const { stop, level } = await startRecorder(jest.fn());

      expect(resume).toHaveBeenCalledTimes(1);
      expect(level()).toBe(-Infinity);
      expect((await stop()).size).toBe(5);
      expect(warned).toHaveBeenCalledTimes(1);
      released();
    });
  });

  it('a running context is left as it is', async () => {
    await startRecorder(jest.fn());
    expect(resume).not.toHaveBeenCalled();
  });

  it('**stop answers the recording, and releases the microphone and the audio context**', async () => {
    const { stop } = await startRecorder(jest.fn());
    const audio = await stop();
    expect([audio.size, audio.type]).toEqual([5, 'audio/webm']);
    released();
  });

  it('**cancel releases both**', async () => {
    const { cancel } = await startRecorder(jest.fn());
    cancel();
    await new Promise((resolve) => setTimeout(resolve));
    released();
  });

  it('**a recorder that can’t start releases both**', async () => {
    define(
      globalThis,
      'MediaRecorder',
      class {
        static readonly isTypeSupported = () => false;
        constructor() {
          throw new DOMException('No', 'NotSupportedError');
        }
      },
    );
    await expect(startRecorder(jest.fn())).rejects.toThrow('No');
    released();
  });

  it('**says when the microphone is lost**, and stop still waits for the last chunk', async () => {
    const onLost = jest.fn();
    const { stop } = await startRecorder(onLost);
    // The browser stops the recorder itself, the chunk a moment later.
    FakeRecorder.last.state = 'inactive';
    track.onended?.();
    expect(onLost).toHaveBeenCalledTimes(1);

    const stopping = stop();
    await new Promise((resolve) => setTimeout(resolve));
    expect(close).not.toHaveBeenCalled();
    FakeRecorder.last.finish();
    expect((await stopping).size).toBe(5);
    released();
  });
});
