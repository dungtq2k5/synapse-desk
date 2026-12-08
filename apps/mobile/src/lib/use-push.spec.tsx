import { renderHook } from '@testing-library/react-native';
import { router } from 'expo-router';
import {
  clearLastNotificationResponseAsync,
  useLastNotificationResponse,
  type NotificationResponse,
} from 'expo-notifications';
import { useOpenTappedNotification } from './use-push';

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useRootNavigationState: () => ({ key: 'root' }),
}));

const tapped = (identifier: string, resourceId: string) =>
  ({
    notification: {
      request: {
        identifier,
        content: { data: { resourceType: 'TICKET', resourceId } },
      },
    },
  }) as unknown as NotificationResponse;

beforeEach(() => jest.clearAllMocks());

describe('useOpenTappedNotification', () => {
  it('opens the tapped request once signed in, and only once', async () => {
    jest
      .mocked(useLastNotificationResponse)
      .mockReturnValue(tapped('n1', 't1'));
    const { rerender } = await renderHook(
      ({ signedIn }: { signedIn: boolean }) =>
        useOpenTappedNotification(signedIn),
      { initialProps: { signedIn: false } },
    );
    // Cold start, signed out: it waits for sign-in.
    expect(router.push).not.toHaveBeenCalled();

    await rerender({ signedIn: true });
    expect(router.push).toHaveBeenCalledWith('/tickets/t1');
    expect(clearLastNotificationResponseAsync).toHaveBeenCalled();

    // Signed out and in again: the same tap doesn't open twice.
    await rerender({ signedIn: false });
    await rerender({ signedIn: true });
    expect(router.push).toHaveBeenCalledTimes(1);
  });

  it('opens the next tap while the app runs', async () => {
    const latest = jest.mocked(useLastNotificationResponse);
    latest.mockReturnValue(tapped('n1', 't1'));
    const { rerender } = await renderHook(
      ({ signedIn }: { signedIn: boolean }) =>
        useOpenTappedNotification(signedIn),
      { initialProps: { signedIn: true } },
    );

    latest.mockReturnValue(tapped('n2', 't2'));
    await rerender({ signedIn: true });
    expect(router.push).toHaveBeenLastCalledWith('/tickets/t2');
  });
});
