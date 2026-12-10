import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react-native';
import * as SplashScreen from 'expo-splash-screen';
import {
  LaunchSplash,
  SPLASH_ALONE_MS,
  Unreachable,
  useLaunchSplash,
} from './launch';

jest.mock('@/components/brand/lockup', () => ({ Lockup: () => null }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
});
afterEach(() => jest.useRealTimers());

describe('useLaunchSplash', () => {
  it('keeps Android’s splash for a quick check, then hides it', async () => {
    const { result, rerender } = await renderHook(
      ({ checking }: { checking: boolean }) => useLaunchSplash(checking),
      { initialProps: { checking: true } },
    );
    // Just short of a second: Android's splash, alone.
    await act(() => jest.advanceTimersByTime(SPLASH_ALONE_MS - 1));
    expect(result.current).toBe(false);
    expect(SplashScreen.hideAsync).not.toHaveBeenCalled();

    await rerender({ checking: false });
    expect(SplashScreen.hideAsync).toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  it('hands over to the app’s splash, with its spinner, after a second', async () => {
    const { result } = await renderHook(() => useLaunchSplash(true));

    await act(() => jest.advanceTimersByTime(SPLASH_ALONE_MS));
    expect(result.current).toBe(true);
    expect(SplashScreen.hideAsync).toHaveBeenCalled();
  });

  it('shows the app’s splash at once on a later check', async () => {
    const { result, rerender } = await renderHook(
      ({ checking }: { checking: boolean }) => useLaunchSplash(checking),
      { initialProps: { checking: false } },
    );
    await act(() => Promise.resolve());

    await rerender({ checking: true });
    expect(result.current).toBe(true);
  });
});

describe('the launch screens', () => {
  it('draws the splash with a spinner and no words', async () => {
    await render(<LaunchSplash />);
    expect(screen.getByLabelText('Loading')).toBeOnTheScreen();
  });

  it('says the gateway didn’t answer, with its message, and tries again', async () => {
    const retry = jest.fn();
    await render(
      <Unreachable message="Network request failed" onRetry={retry} />,
    );

    expect(screen.getByText('Couldn’t reach SynapseDesk')).toBeOnTheScreen();
    expect(screen.getByText('Network request failed')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Try again'));
    expect(retry).toHaveBeenCalled();
  });
});
