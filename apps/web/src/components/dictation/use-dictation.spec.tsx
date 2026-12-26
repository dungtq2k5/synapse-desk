import { transcriptionsControllerTranscribeV1 } from '@synapsedesk/api-client';
import {
  DICTATION_LIMIT_MS,
  DOUBLE_PRESS_MS,
  WAVE_BAR_MS,
} from '@synapsedesk/client-logic';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Composer } from '@/components/ticket/composer';
import { startRecorder } from '@/lib/recorder';
import { announce } from '@/lib/toast';

const push = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
jest.mock('@/lib/recorder', () => ({ startRecorder: jest.fn() }));
jest.mock('@/lib/toast', () => ({
  ...jest.requireActual<object>('@/lib/toast'),
  announce: jest.fn(),
}));
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  transcriptionsControllerTranscribeV1: jest.fn(),
}));

const start = jest.mocked(startRecorder);
const transcribe = jest.mocked(transcriptionsControllerTranscribeV1);

const recorder = (audio = new Blob(['voice'])) => ({
  stop: jest.fn(() => Promise.resolve(audio)),
  cancel: jest.fn(),
  level: jest.fn(() => -Infinity),
});

/** The person's setting for motion; jsdom has none. */
const motion = (reduced: boolean) => {
  window.matchMedia = ((media: string) => ({
    matches: reduced,
    media,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
};

const answer = (text: string) =>
  ({ data: { text, language: 'en', durationMs: 900 } }) as never;

/** A permission prompt left open: `allow` is the person's answer. */
const prompt = () => {
  const opened = recorder();
  let allow = () => {};
  start.mockReturnValueOnce(
    new Promise((resolve) => {
      allow = () => resolve(opened);
    }),
  );
  return { opened, allow: () => act(() => Promise.resolve(allow())) };
};

const setup = (
  generateDraft?: () => Promise<never>,
  presign?: () => Promise<never>,
  agent = true,
) => {
  const onTyping = jest.fn();
  const onSend = jest.fn();
  const view = render(
    <Composer
      agent={agent}
      requesterName="Priya Shah"
      onSend={onSend}
      onTyping={onTyping}
      generateDraft={generateDraft}
      presign={presign}
    />,
  );
  return { ...view, onTyping, onSend, user: userEvent.setup() };
};
const mic = () => screen.getByRole('button', { name: 'Dictate' });

/** Moves the clock past the moment in which a press belongs to a double press. */
const settle = () => {
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now + DOUBLE_PRESS_MS);
};

afterEach(() => {
  jest.clearAllMocks();
  push.mockReset();
  // With what a row queued and never used.
  start.mockReset();
  transcribe.mockReset();
  jest.restoreAllMocks();
});

beforeEach(() => {
  motion(true);
  Object.defineProperty(globalThis, 'MediaRecorder', {
    configurable: true,
    value: class {},
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: jest.fn() },
  });
});

describe('dictation', () => {
  it('shows no mic when the browser can’t record', () => {
    Reflect.deleteProperty(globalThis, 'MediaRecorder');
    setup();
    expect(screen.queryByRole('button', { name: 'Dictate' })).toBeNull();
  });

  it('**releases a microphone allowed after the box is gone**', async () => {
    const { opened, allow } = prompt();
    const { user, unmount } = setup();
    await user.click(mic());
    unmount();
    await allow();
    expect(opened.cancel).toHaveBeenCalledTimes(1);
  });

  it('**releases a microphone allowed after the message was sent**', async () => {
    const { opened, allow } = prompt();
    const { user } = setup();
    await user.type(screen.getByRole('textbox'), 'Sent instead');
    await user.click(mic());
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    await allow();
    expect(opened.cancel).toHaveBeenCalledTimes(1);
    expect(mic()).toBeInTheDocument();
  });

  it('**a second press keeps one recording**, and releases the other', async () => {
    const first = prompt();
    const second = prompt();
    const { user } = setup();
    await user.click(mic());
    await user.click(mic());
    await first.allow();
    await second.allow();
    expect(first.opened.cancel).toHaveBeenCalledTimes(1);
    expect(second.opened.cancel).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'Stop recording' }),
    ).toHaveFocus();
  });

  it('**a press within 500 ms on Stop or Cancel is the button’s they replaced**', async () => {
    const opened = recorder();
    start.mockResolvedValueOnce(opened);
    transcribe.mockResolvedValueOnce(answer('Approved.'));
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const { user } = setup();
    await user.click(mic());
    const stop = screen.getByRole('button', { name: 'Stop recording' });

    clock.mockReturnValue(1_000 + DOUBLE_PRESS_MS - 1);
    await user.click(screen.getByRole('button', { name: 'Cancel recording' }));
    await user.click(stop);
    expect(opened.cancel).not.toHaveBeenCalled();
    expect(opened.stop).not.toHaveBeenCalled();

    clock.mockReturnValue(1_000 + DOUBLE_PRESS_MS);
    let transcribed: (audio: Blob) => void = () => {};
    opened.stop.mockReturnValueOnce(
      new Promise((resolve) => {
        transcribed = resolve;
      }),
    );
    await user.click(stop);
    await user.click(
      screen.getByRole('button', { name: 'Cancel transcribing' }),
    );
    await act(() => Promise.resolve(transcribed(new Blob(['voice']))));
    expect(await screen.findByDisplayValue('Approved.')).toBeInTheDocument();
  });

  it('**just after Cancel, Send and the mic ignore a press**: they are where Cancel was', async () => {
    const second = recorder();
    start.mockResolvedValueOnce(recorder()).mockResolvedValueOnce(second);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const { user, onSend } = setup();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Unfinished' },
    });
    await user.click(mic());
    clock.mockReturnValue(5_000);
    await user.click(screen.getByRole('button', { name: 'Cancel recording' }));

    clock.mockReturnValue(5_000 + DOUBLE_PRESS_MS - 1);
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    await user.click(mic());
    expect(onSend).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(5_000 + DOUBLE_PRESS_MS);
    await user.click(screen.getByRole('button', { name: 'Send reply' }));
    expect(onSend).toHaveBeenCalledTimes(1);
    await user.click(mic());
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('**a clock set back holds no press**', async () => {
    const opened = recorder();
    start.mockResolvedValueOnce(opened);
    const { user } = setup();
    await user.click(mic());
    const anHourBack = Date.now() - 3_600_000;
    jest.spyOn(Date, 'now').mockReturnValue(anHourBack);
    await user.click(screen.getByRole('button', { name: 'Cancel recording' }));
    expect(opened.cancel).toHaveBeenCalledTimes(1);
  });

  it('**a held Enter presses neither Stop nor Cancel**', async () => {
    start.mockResolvedValueOnce(recorder());
    const { user } = setup();
    await user.click(mic());
    for (const name of ['Stop recording', 'Cancel recording']) {
      const button = screen.getByRole('button', { name });
      // False when the browser's own press was prevented.
      expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(
        false,
      );
      expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
    }
  });

  describe('the wave', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    const heights = (container: HTMLElement) =>
      [...container.querySelectorAll<HTMLElement>('[data-wave] > span')].map(
        (bar) => bar.style.height,
      );
    /** Presses the mic and lets the recording start. */
    const record = () =>
      act(async () => {
        fireEvent.click(mic());
        await jest.advanceTimersByTimeAsync(0);
      });

    it('**moves one bar every 100 ms, the newest at the right**', async () => {
      motion(false);
      const opened = recorder();
      opened.level.mockReturnValueOnce(0).mockReturnValueOnce(-20);
      start.mockResolvedValueOnce(opened);
      jest.useFakeTimers();
      const { container } = setup();
      await record();
      expect(heights(container)).toEqual(Array(40).fill('3px'));

      await act(() => jest.advanceTimersByTimeAsync(2 * WAVE_BAR_MS));

      expect(heights(container)).toEqual([
        ...Array<string>(38).fill('3px'),
        '24px',
        '13.5px',
      ]);
    });

    it('**is a still dot when the person asked for less motion**', async () => {
      const opened = recorder();
      start.mockResolvedValueOnce(opened);
      jest.useFakeTimers();
      const { container } = setup();
      await record();
      await act(() => jest.advanceTimersByTimeAsync(10 * WAVE_BAR_MS));

      expect(container.querySelector('[data-wave="still"]')).toBeVisible();
      expect(heights(container)).toEqual([]);
      expect(opened.level).not.toHaveBeenCalled();
    });
  });

  it('**the paperclip stays, off, until the bar goes**', async () => {
    start.mockResolvedValueOnce(recorder());
    const { user } = setup(undefined, () => new Promise<never>(() => {}));
    const clip = () => screen.getByRole('button', { name: 'Attach files' });
    expect(clip()).toBeEnabled();
    await user.click(mic());
    expect(clip()).toBeDisabled();
    settle();
    await user.click(screen.getByRole('button', { name: 'Cancel recording' }));
    expect(clip()).toBeEnabled();
  });

  it('**leaving the page asks first only while recording or transcribing**', async () => {
    const asked = () =>
      !globalThis.dispatchEvent(
        new Event('beforeunload', { cancelable: true }),
      );
    start.mockResolvedValueOnce(recorder());
    let arrive: (value: never) => void = () => {};
    transcribe.mockReturnValueOnce(
      new Promise((resolve) => {
        arrive = resolve;
      }),
    );
    const { user } = setup();
    expect(asked()).toBe(false);
    await user.click(mic());
    expect(asked()).toBe(true);
    settle();
    await user.click(screen.getByRole('button', { name: 'Stop recording' }));
    expect(screen.getByText('Transcribing…')).toBeVisible();
    expect(asked()).toBe(true);
    await act(() => Promise.resolve(arrive(answer('Approved.'))));
    expect(await screen.findByDisplayValue('Approved.')).toBeVisible();
    expect(asked()).toBe(false);
  });

  describe('a link to another page while recording or transcribing', () => {
    const NAME = 'Discard your recording?';
    const dialog = () => screen.queryByRole('alertdialog', { name: NAME });
    const button = (name: string) => screen.getByRole('button', { name });
    /** Recording, beside the links a page has. */
    const recording = async (agent = true) => {
      const opened = recorder();
      start.mockResolvedValueOnce(opened);
      let arrive: (value: never) => void = () => {};
      let fail: (error: Error) => void = () => {};
      transcribe.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          arrive = resolve;
          fail = reject;
        }),
      );
      const view = setup(undefined, undefined, agent);
      render(
        <>
          {/* As Next's Link: it stops the browser and goes itself. */}
          <a
            href="/knowledge"
            onClick={(event) => {
              event.preventDefault();
              push('/knowledge');
            }}
          >
            Knowledge
          </a>
          <a href="#main">Skip to content</a>
        </>,
      );
      await view.user.click(mic());
      await screen.findByRole('button', { name: 'Stop recording' });
      return {
        ...view,
        opened,
        arrive: (words: string) =>
          act(() => Promise.resolve(arrive(answer(words)))),
        fail: () => act(() => Promise.resolve(fail(new Error('down')))),
        leave: () =>
          view.user.click(screen.getByRole('link', { name: 'Knowledge' })),
        stop: async () => {
          settle();
          await view.user.click(button('Stop recording'));
        },
      };
    };

    it('**asks while recording**; Stay keeps recording, and so does Escape', async () => {
      const { opened, leave, user } = await recording();
      await leave();

      expect(dialog()).toHaveAccessibleDescription(
        'If you leave this page, you’ll lose what you said.',
      );
      expect(button('Stay on this page')).toHaveFocus();
      await user.click(button('Stay on this page'));
      expect(dialog()).toBeNull();

      await leave();
      await user.keyboard('{Escape}');
      expect(dialog()).toBeNull();
      expect(opened.cancel).not.toHaveBeenCalled();
      expect(opened.stop).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
    });

    it('**Discard releases the microphone, then goes there**', async () => {
      const { opened, leave, user } = await recording();
      push.mockImplementation(() =>
        expect(opened.cancel).toHaveBeenCalledTimes(1),
      );
      await leave();
      await user.click(button('Discard recording'));

      expect(push.mock.calls).toEqual([['/knowledge']]);
      expect(transcribe).not.toHaveBeenCalled();
    });

    it('**asks in the requester’s reply box too**', async () => {
      const { opened, leave, user } = await recording(false);
      await leave();
      expect(dialog()).toBeInTheDocument();
      await user.click(button('Discard recording'));

      expect(opened.cancel).toHaveBeenCalledTimes(1);
      expect(push.mock.calls).toEqual([['/knowledge']]);
    });

    it('**asks while transcribing**; Discard cancels it', async () => {
      const { leave, stop, user } = await recording();
      await stop();
      await leave();
      expect(dialog()).toBeInTheDocument();
      await user.click(button('Discard recording'));

      expect(transcribe.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(push.mock.calls).toEqual([['/knowledge']]);
    });

    it.each(['the words land', 'it fails'])(
      '**the dialog stays as it is when %s behind it**, with the focus',
      async (what) => {
        const { arrive, fail, leave, stop, user } = await recording();
        await stop();
        await leave();
        if (what === 'it fails') await fail();
        else await arrive('Approved.');

        expect(dialog()).toBeInTheDocument();
        expect(dialog()).toContainElement(
          document.activeElement as HTMLElement,
        );
        await user.click(button('Discard recording'));
        expect(push.mock.calls).toEqual([['/knowledge']]);
      },
    );

    it('**at the minute it stops and is transcribed behind the dialog**', async () => {
      jest.useFakeTimers({ advanceTimers: true });
      const { opened, leave } = await recording();
      await leave();
      await act(() => jest.advanceTimersByTimeAsync(DICTATION_LIMIT_MS));
      jest.useRealTimers();

      expect(opened.stop).toHaveBeenCalledTimes(1);
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(dialog()).toBeInTheDocument();
    });

    it('**a link within the page passes**, and any link does when nothing is recorded', async () => {
      const { leave, user, arrive, stop } = await recording();
      await user.click(screen.getByRole('link', { name: 'Skip to content' }));
      expect(dialog()).toBeNull();

      await stop();
      await arrive('Approved.');
      await leave();
      expect(push.mock.calls).toEqual([['/knowledge']]);
      expect(dialog()).toBeNull();
    });
  });

  describe('a microphone lost while recording', () => {
    /** Loses it `after` ms of recording. */
    const lose = (after: number) => {
      const now = performance.now();
      jest.spyOn(performance, 'now').mockReturnValue(now + after);
      return act(() => Promise.resolve(start.mock.calls[0][0]()));
    };
    /** Records with the clock held, so `lose` is exact. */
    const record = async (opened: ReturnType<typeof recorder>) => {
      start.mockResolvedValueOnce(opened);
      jest.spyOn(performance, 'now').mockReturnValue(5_000);
      const { user } = setup();
      await user.click(mic());
    };

    it('**after a second, has what was said transcribed**', async () => {
      const opened = recorder();
      transcribe.mockResolvedValueOnce(answer('Half a sentence'));
      await record(opened);
      await lose(1_000);
      expect(
        await screen.findByDisplayValue('Half a sentence'),
      ).toBeInTheDocument();
      expect(opened.stop).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['sooner, whatever the browser recorded', 999, recorder()],
      ['later, but with nothing recorded', 1_000, recorder(new Blob([]))],
    ])(
      '**%s: says it couldn’t start** and sends nothing',
      async (_, after, opened) => {
        await record(opened);
        await lose(after);
        expect(await screen.findByRole('alert')).toHaveTextContent(
          'Couldn’t start recording',
        );
        expect(transcribe).not.toHaveBeenCalled();
        expect(screen.getByRole('textbox')).toHaveFocus();
        expect(mic()).toBeInTheDocument();
      },
    );
  });

  it('**three dictations in a row**: each one’s words go after the last’s', async () => {
    const { user } = setup();
    let clock = Date.now();
    const now = jest.spyOn(Date, 'now');
    for (const [words, shown] of [
      ['The desk', 'The desk'],
      ['is approved,', 'The desk is approved,'],
      ['order it.', 'The desk is approved, order it.'],
    ]) {
      start.mockResolvedValueOnce(recorder());
      transcribe.mockResolvedValueOnce(answer(words));
      now.mockReturnValue((clock += DOUBLE_PRESS_MS));
      await user.click(mic());
      now.mockReturnValue((clock += DOUBLE_PRESS_MS));
      await user.click(screen.getByRole('button', { name: 'Stop recording' }));
      expect(await screen.findByDisplayValue(shown)).toHaveFocus();
    }
  });

  it('**says nothing while recording**, even when the message type changes', async () => {
    start.mockResolvedValueOnce(recorder());
    const { user } = setup();
    await user.click(mic());
    await user.click(screen.getByRole('radio', { name: 'Internal note' }));
    expect(announce).not.toHaveBeenCalled();
  });

  it('**sends no typing signal**, and Try again sends the same recording', async () => {
    start.mockResolvedValueOnce(recorder());
    transcribe.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    transcribe.mockResolvedValueOnce(answer('Approved.'));
    const { user, onTyping } = setup();
    await user.click(mic());
    settle();
    await user.click(screen.getByRole('button', { name: 'Stop recording' }));
    expect(
      await screen.findByText('Check your connection and try again.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByDisplayValue('Approved.')).toHaveFocus();
    expect(transcribe.mock.calls[1][0].audio).toBe(
      transcribe.mock.calls[0][0].audio,
    );
    expect(onTyping).not.toHaveBeenCalledWith(true);
  });

  it.each([
    [
      '**no microphone** is only NotFoundError',
      new DOMException('none', 'NotFoundError'),
      'No microphone was found',
      'Connect one and try again. You can still type.',
    ],
    [
      '**a microphone another app holds** didn’t start',
      new DOMException('busy', 'NotReadableError'),
      'Couldn’t start recording',
      'Another app may be using the microphone. Close that app, then try again. You can still type.',
    ],
    [
      'nor did a recorder that wouldn’t load',
      new Error('Loading chunk failed'),
      'Couldn’t start recording',
      'Another app may be using the microphone. Close that app, then try again. You can still type.',
    ],
  ])('%s', async (_, error, title, text) => {
    start.mockRejectedValueOnce(error);
    const { user } = setup();
    await user.click(mic());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(title);
    expect(alert).toHaveTextContent(text);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('**the over-limit alert gives the box the focus back**', async () => {
    start.mockResolvedValueOnce(recorder());
    transcribe.mockResolvedValueOnce(answer('one word too many'));
    const { user } = setup();
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'a'.repeat(19_990) },
    });
    await user.click(mic());
    settle();
    await user.click(screen.getByRole('button', { name: 'Stop recording' }));
    expect(
      await screen.findByText('Couldn’t add your words'),
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  describe('while an AI draft is being written', () => {
    /** Opens the draft panel; the draft is never answered. */
    const openPanel = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole('button', { name: 'Draft with AI' }));
      return screen.getByRole('button', { name: 'Generate draft' });
    };
    const never = () => new Promise<never>(() => {});

    it('**Try again waits**, and its recording is still there after', async () => {
      start.mockResolvedValueOnce(recorder());
      transcribe.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      transcribe.mockResolvedValueOnce(answer('Approved.'));
      const { user } = setup(never);
      await user.click(mic());
      settle();
      await user.click(screen.getByRole('button', { name: 'Stop recording' }));
      const retry = await screen.findByRole('button', { name: 'Try again' });

      await user.click(await openPanel(user));
      expect(retry).toBeDisabled();
      expect(transcribe).toHaveBeenCalledTimes(1);

      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await user.click(retry);
      expect(await screen.findByDisplayValue('Approved.')).toBeInTheDocument();
      expect(transcribe.mock.calls[1][0].audio).toBe(
        transcribe.mock.calls[0][0].audio,
      );
    });

    it('**a microphone allowed too late records nothing**', async () => {
      const { opened, allow } = prompt();
      const { user } = setup(never);
      await user.click(mic());
      await user.click(await openPanel(user));
      await allow();
      expect(opened.cancel).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByRole('button', { name: 'Stop recording' }),
      ).toBeNull();
    });

    it('**and no draft starts under a recording**, from a panel already open', async () => {
      start.mockResolvedValueOnce(recorder());
      const generate = jest.fn(never);
      const { user } = setup(generate);
      const button = await openPanel(user);
      await user.click(mic());
      expect(button).toBeDisabled();
      await user.type(
        screen.getByRole('textbox', { name: 'Instruction (optional)' }),
        '{Enter}',
      );
      expect(generate).not.toHaveBeenCalled();
    });
  });
});
