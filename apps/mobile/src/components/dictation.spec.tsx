import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Linking, Text } from 'react-native';
import type { Dictation, ShownAlert } from '@/lib/use-dictation';
import { DictationAlertView, DictationFooter } from './dictation';

const dictation = (over: Partial<Dictation> = {}): Dictation => ({
  phase: 'idle',
  active: false,
  alert: null,
  locked: false,
  settling: () => false,
  start: jest.fn(),
  stop: jest.fn(),
  cancel: jest.fn(),
  retry: jest.fn(),
  level: () => -160,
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

/** The footer of a box with an "Attach" and a "Send". */
const Footer = ({ dictation: shown }: { dictation: Dictation }) => (
  <DictationFooter
    dictation={shown}
    start={<Text>Attach</Text>}
    send={<Text>Send</Text>}
  />
);

/** The bars' heights, oldest first. */
const bars = () =>
  screen
    .getByTestId('wave', { includeHiddenElements: true })
    .children.map((bar) =>
      typeof bar === 'string' ? bar : bar.props.style?.height,
    );
const dot = () =>
  screen.queryByTestId('recording-dot', { includeHiddenElements: true });
let motion: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  motion = jest
    .spyOn(AccessibilityInfo, 'isReduceMotionEnabled')
    .mockResolvedValue(false);
});
afterEach(() => {
  jest.clearAllMocks();
  jest.useRealTimers();
});

describe('DictationFooter, idle', () => {
  it('is named Dictate, and starts a dictation', async () => {
    const shown = dictation();
    await render(<Footer dictation={shown} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Dictate' }));
    expect(shown.start).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Attach')).toBeOnTheScreen();
    expect(screen.getByText('Send')).toBeOnTheScreen();
    expect(screen.queryByText('Transcribing…')).toBeNull();
  });

  it('is off while the box is sending', async () => {
    await render(<Footer dictation={dictation({ locked: true })} />);
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeDisabled();
  });
});

describe('DictationFooter, dictating', () => {
  it('counts up while recording, with Cancel and Stop', async () => {
    const shown = dictation({ phase: 'recording', active: true });
    await render(<Footer dictation={shown} />);
    expect(screen.getByText('Attach')).toBeOnTheScreen();
    expect(screen.queryByText('Send')).toBeNull();
    expect(screen.queryByText('Transcribing…')).toBeNull();
    expect(screen.getByText('0:00 / 1:00')).toBeOnTheScreen();
    await act(() => jest.advanceTimersByTimeAsync(12_400));
    // One width for every digit, or the wave's edge would move each second.
    expect(screen.getByText('0:12 / 1:00')).toHaveStyle({
      fontVariant: ['tabular-nums'],
    });

    await fireEvent.press(
      screen.getByRole('button', { name: 'Stop recording' }),
    );
    expect(shown.stop).toHaveBeenCalledTimes(1);
    await fireEvent.press(
      screen.getByRole('button', { name: 'Cancel recording' }),
    );
    expect(shown.cancel).toHaveBeenCalledTimes(1);
  });

  it('its wave moves one bar every 100 ms, the newest last', async () => {
    const level = jest.fn(() => -20);
    await render(
      <Footer
        dictation={dictation({ phase: 'recording', active: true, level })}
      />,
    );
    expect(bars()).toEqual(Array(40).fill(3));
    await act(() => jest.advanceTimersByTimeAsync(99));
    expect(level).not.toHaveBeenCalled();
    await act(() => jest.advanceTimersByTimeAsync(1));
    level.mockReturnValue(0);
    await act(() => jest.advanceTimersByTimeAsync(100));
    expect(level).toHaveBeenCalledTimes(2);
    expect(bars()).toHaveLength(40);
    expect(bars().slice(-3)).toEqual([3, 13.5, 24]);
    expect(dot()).toBeNull();
    // Decorative: a screen reader never finds it.
    expect(screen.queryByTestId('wave')).toBeNull();
  });

  it('with less motion, a still red dot and no wave', async () => {
    motion.mockResolvedValue(true);
    const level = jest.fn(() => -20);
    await render(
      <Footer
        dictation={dictation({ phase: 'recording', active: true, level })}
      />,
    );
    expect(dot()).not.toBeNull();
    await act(() => jest.advanceTimersByTimeAsync(1_000));
    // Only the dot, which has no height of its own.
    expect(bars()).toEqual([undefined]);
    expect(level).not.toHaveBeenCalled();
  });

  it('its clock and its wave end with it, even one not begun yet', async () => {
    let answer: (reduced: boolean) => void = () => undefined;
    motion.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const shown = dictation({ phase: 'recording', active: true });
    const early = await render(<Footer dictation={shown} />);
    await early.unmount();
    answer(false);
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(0);

    const level = jest.fn(() => -20);
    const begun = await render(<Footer dictation={{ ...shown, level }} />);
    await act(() => jest.advanceTimersByTimeAsync(100));
    await begun.unmount();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(level).toHaveBeenCalledTimes(1);
  });

  it('the mic BECOMES Stop, one view, so a screen reader on it stays there', async () => {
    const focus = jest
      .spyOn(AccessibilityInfo, 'sendAccessibilityEvent')
      .mockImplementation(() => undefined);
    const view = await render(<Footer dictation={dictation()} />);
    const mic = screen.getByTestId('dictate');
    await view.rerender(
      <Footer dictation={dictation({ phase: 'recording', active: true })} />,
    );
    expect(screen.getByTestId('stop-recording')).toBe(mic);
    expect(focus).not.toHaveBeenCalled();
    // Back to Stop, if the box took it while it locked.
    await act(() => jest.advanceTimersByTimeAsync(1_000));
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls[0]?.[0]).toMatchObject({
      props: { testID: 'stop-recording' },
    });
  });

  it.each([
    ['Dictate', 'dictate', 'idle', 'start'],
    ['Stop', 'stop-recording', 'recording', 'stop'],
    ['Cancel', 'cancel-dictation', 'recording', 'cancel'],
    ['Cancel', 'cancel-dictation', 'transcribing', 'cancel'],
  ] as const)(
    'a tap on %s (%s, %s) isn’t meant while the buttons are changing places',
    async (_, id, phase, press) => {
      const settling = jest.fn(() => true);
      const shown = dictation({ phase, active: phase !== 'idle', settling });
      await render(<Footer dictation={shown} />);
      await fireEvent.press(screen.getByTestId(id));
      expect(shown[press]).not.toHaveBeenCalled();
      settling.mockReturnValue(false);
      await fireEvent.press(screen.getByTestId(id));
      expect(shown[press]).toHaveBeenCalledTimes(1);
    },
  );

  it('moves the screen reader to Cancel once Stop is gone', async () => {
    const focus = jest
      .spyOn(AccessibilityInfo, 'sendAccessibilityEvent')
      .mockImplementation(() => undefined);
    const view = await render(
      <Footer dictation={dictation({ phase: 'recording', active: true })} />,
    );
    await view.rerender(
      <Footer dictation={dictation({ phase: 'transcribing', active: true })} />,
    );
    // And stays there.
    await act(() => jest.advanceTimersByTimeAsync(1_000));
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls[0]?.[0]).toMatchObject({
      props: { testID: 'cancel-dictation' },
    });
  });

  it('says it’s transcribing, with only Cancel', async () => {
    const shown = dictation({ phase: 'transcribing', active: true });
    await render(<Footer dictation={shown} />);
    expect(screen.getByText('Transcribing…')).toBeOnTheScreen();
    expect(screen.getByText('Attach')).toBeOnTheScreen();
    expect(screen.queryByTestId('stop-recording')).toBeNull();
    expect(screen.queryByText('Send')).toBeNull();
    expect(
      screen.queryByTestId('wave', { includeHiddenElements: true }),
    ).toBeNull();
    await fireEvent.press(
      screen.getByRole('button', { name: 'Cancel transcribing' }),
    );
    expect(shown.cancel).toHaveBeenCalledTimes(1);
  });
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
