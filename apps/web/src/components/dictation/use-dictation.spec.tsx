import { transcriptionsControllerTranscribeV1 } from '@synapsedesk/api-client';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Composer } from '@/components/ticket/composer';
import { startRecorder } from '@/lib/recorder';
import { announce } from '@/lib/toast';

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

const recorder = () => ({
  stop: jest.fn(() => Promise.resolve(new Blob(['voice']))),
  cancel: jest.fn(),
});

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

const setup = (generateDraft?: () => Promise<never>) => {
  const onTyping = jest.fn();
  const view = render(
    <Composer
      agent
      requesterName="Priya Shah"
      onSend={jest.fn()}
      onTyping={onTyping}
      generateDraft={generateDraft}
    />,
  );
  return { ...view, onTyping, user: userEvent.setup() };
};
const mic = () => screen.getByRole('button', { name: 'Dictate' });

afterEach(() => jest.clearAllMocks());

beforeEach(() => {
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
