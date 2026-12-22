import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Animated, Linking } from 'react-native';
import type { Dictation, ShownAlert } from '@/lib/use-dictation';
import { DictationAlertView, MicButton, VoiceBar } from './dictation';

const dictation = (over: Partial<Dictation> = {}): Dictation => ({
  phase: 'idle',
  active: false,
  alert: null,
  locked: false,
  start: jest.fn(),
  stop: jest.fn(),
  cancel: jest.fn(),
  retry: jest.fn(),
  input: { onSelectionChange: jest.fn() },
  ...over,
});
const alert = (over: Partial<ShownAlert>): ShownAlert => ({
  kind: 'failed',
  title: 'Couldn’t turn your recording into text',
  text: 'No speech was heard!',
  retry: false,
  ...over,
});

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

describe('MicButton', () => {
  it('is named Dictate, and starts a dictation', async () => {
    const shown = dictation();
    await render(<MicButton dictation={shown} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Dictate' }));
    expect(shown.start).toHaveBeenCalledTimes(1);
  });

  it('is off while the box is sending', async () => {
    await render(<MicButton dictation={dictation({ locked: true })} />);
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeDisabled();
  });
});

describe('VoiceBar', () => {
  it('counts up while recording, with Cancel and Stop', async () => {
    const shown = dictation({ phase: 'recording', active: true });
    await render(<VoiceBar dictation={shown} />);
    expect(screen.getByText('Recording')).toBeOnTheScreen();
    expect(screen.getByText('0:00 / 1:00')).toBeOnTheScreen();
    await act(() => jest.advanceTimersByTimeAsync(12_400));
    expect(screen.getByText('0:12 / 1:00')).toBeOnTheScreen();

    await fireEvent.press(
      screen.getByRole('button', { name: 'Stop recording' }),
    );
    expect(shown.stop).toHaveBeenCalledTimes(1);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Cancel recording' }),
    );
    expect(shown.cancel).toHaveBeenCalledTimes(1);
  });

  it('its clock and its pulse end with it, even one not begun yet', async () => {
    const pulse = { start: jest.fn(), stop: jest.fn(), reset: jest.fn() };
    jest.spyOn(Animated, 'loop').mockReturnValue(pulse);
    let answer: (reduced: boolean) => void = () => undefined;
    jest
      .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
      .mockReturnValue(new Promise((done) => (answer = done)));
    const view = await render(
      <VoiceBar dictation={dictation({ phase: 'recording', active: true })} />,
    );
    await view.unmount();
    answer(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(pulse.start).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('says it’s transcribing, with only Cancel', async () => {
    const shown = dictation({ phase: 'transcribing', active: true });
    await render(<VoiceBar dictation={shown} />);
    expect(screen.getByText('Transcribing…')).toBeOnTheScreen();
    expect(screen.getByText('This takes a few seconds.')).toBeOnTheScreen();
    expect(screen.queryByText('Stop')).toBeNull();
    expect(screen.queryByTestId('recording-dot')).toBeNull();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Cancel transcribing' }),
    );
    expect(shown.cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, 1],
    [true, 0],
  ])(
    'with less motion %s, the dot’s pulse starts %i times',
    async (reduced, times) => {
      const pulse = { start: jest.fn(), stop: jest.fn(), reset: jest.fn() };
      jest.spyOn(Animated, 'loop').mockReturnValue(pulse);
      jest
        .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
        .mockResolvedValue(reduced);
      const view = await render(
        <VoiceBar
          dictation={dictation({ phase: 'recording', active: true })}
        />,
      );
      expect(pulse.start).toHaveBeenCalledTimes(times);
      await view.unmount();
      expect(pulse.stop).toHaveBeenCalledTimes(1);
    },
  );
});

describe('DictationAlertView', () => {
  it('shows nothing without an alert', async () => {
    await render(<DictationAlertView dictation={dictation()} />);
    expect(screen.toJSON()).toBeNull();
  });

  it('opens Android settings when microphone access is off', async () => {
    const open = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    await render(
      <DictationAlertView
        dictation={dictation({
          alert: alert({ kind: 'off', title: 'Microphone access is off' }),
        })}
      />,
    );
    expect(screen.getByText('Microphone access is off')).toBeOnTheScreen();
    expect(screen.queryByText('Try again')).toBeNull();
    await fireEvent.press(screen.getByText('Open Android settings'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['failed', 'text-destructive-subtle-foreground'],
    ['mic', 'text-warning-subtle-foreground'],
    ['off', 'text-warning-subtle-foreground'],
  ] as const)(
    'a %s alert reads as an error or a warning',
    async (kind, color) => {
      await render(
        <DictationAlertView
          dictation={dictation({ alert: alert({ kind }) })}
        />,
      );
      expect(
        screen.getByText('No speech was heard!').props.className,
      ).toContain(color);
    },
  );

  it('offers no button when only another recording can help', async () => {
    await render(
      <DictationAlertView dictation={dictation({ alert: alert({}) })} />,
    );
    expect(screen.getByText('No speech was heard!')).toBeOnTheScreen();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('Try again retries, unless the box is sending', async () => {
    const shown = dictation({ alert: alert({ retry: true }) });
    const view = await render(<DictationAlertView dictation={shown} />);
    await fireEvent.press(screen.getByText('Try again'));
    expect(shown.retry).toHaveBeenCalledTimes(1);
    await view.rerender(
      <DictationAlertView dictation={{ ...shown, locked: true }} />,
    );
    expect(screen.getByTestId('retry-dictation')).toBeDisabled();
  });
});
