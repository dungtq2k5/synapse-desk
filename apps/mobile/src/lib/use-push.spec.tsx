import { renderHook } from '@testing-library/react-native';
import { router } from 'expo-router';
import {
  clearLastNotificationResponseAsync,
  setNotificationHandler,
  useLastNotificationResponse,
  type Notification,
  type NotificationResponse,
} from 'expo-notifications';
import { useOpenTappedNotification, useScreenForPush } from './use-push';

let mockPathname = '/';
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn() },
  usePathname: () => mockPathname,
  useRootNavigationState: () => ({ key: 'root' }),
}));

// Captured before the mocks are cleared: registered when the module loads.
const handler = jest.mocked(setNotificationHandler).mock.calls[0]?.[0];

const notification = (identifier: string, resourceId: string) =>
  ({
    request: {
      identifier,
      content: { data: { resourceType: 'TICKET', resourceId } },
    },
  }) as unknown as Notification;
const tapped = (identifier: string, resourceId: string) =>
  ({
    notification: notification(identifier, resourceId),
  }) as unknown as NotificationResponse;

const renderOpener = (signedIn: boolean) =>
  renderHook(
    ({ signedIn: now }: { signedIn: boolean }) =>
      useOpenTappedNotification(now),
    { initialProps: { signedIn } },
  );

beforeEach(() => jest.clearAllMocks());

describe('useOpenTappedNotification', () => {
  it('opens the request that started the app once signed in, only once, with My requests under it', async () => {
    jest
      .mocked(useLastNotificationResponse)
      .mockReturnValue(tapped('n1', 't1'));
    const order: string[] = [];
    jest.mocked(router.navigate).mockImplementation((href) => {
      order.push(`navigate ${href as string}`);
    });
    jest.mocked(router.push).mockImplementation((href) => {
      order.push(`push ${href as string}`);
    });
    const { rerender } = await renderOpener(false);
    // Cold start, signed out: it waits for sign-in.
    expect(order).toEqual([]);

    await rerender({ signedIn: true });
    expect(order).toEqual(['navigate /requests', 'push /tickets/t1']);
    expect(clearLastNotificationResponseAsync).toHaveBeenCalled();

    // Signed out and in again: the same tap doesn't open twice.
    await rerender({ signedIn: false });
    await rerender({ signedIn: true });
    expect(router.push).toHaveBeenCalledTimes(1);
  });

  it('opens a tap on the running app over the screen that’s there', async () => {
    const latest = jest.mocked(useLastNotificationResponse);
    latest.mockReturnValue(null);
    const { rerender } = await renderOpener(true);

    latest.mockReturnValue(tapped('n2', 't2'));
    await rerender({ signedIn: true });
    expect(router.push).toHaveBeenLastCalledWith('/tickets/t2');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it.each([
    ['started the app', true],
    ['on the running app', false],
  ])(
    'opens the feed for a tap that isn’t a ticket’s, %s, with nothing under it',
    async (_when, cold) => {
      const latest = jest.mocked(useLastNotificationResponse);
      const planChanged = {
        notification: {
          request: {
            identifier: 'n4',
            content: { data: { resourceType: 'ORGANIZATION' } },
          },
        },
      } as unknown as NotificationResponse;
      latest.mockReturnValue(cold ? planChanged : null);
      const { rerender } = await renderOpener(true);
      latest.mockReturnValue(planChanged);
      await rerender({ signedIn: true });

      expect(jest.mocked(router.navigate).mock.calls).toEqual([
        ['/notifications'],
      ]);
      expect(router.push).not.toHaveBeenCalled();
    },
  );

  it('waits for the hook to know before deciding a tap started the app', async () => {
    const latest = jest.mocked(useLastNotificationResponse);
    latest.mockReturnValue(undefined);
    const { rerender } = await renderOpener(true);
    latest.mockReturnValue(null);
    await rerender({ signedIn: true });

    latest.mockReturnValue(tapped('n3', 't3'));
    await rerender({ signedIn: true });
    expect(router.navigate).not.toHaveBeenCalled();
  });
});

describe('a push while the app is open', () => {
  it('shows on any other screen, and not on the request it’s about', async () => {
    mockPathname = '/tickets/t1';
    await renderHook(() => useScreenForPush());

    await expect(
      handler?.handleNotification(notification('n', 't1')),
    ).resolves.toMatchObject({
      shouldShowBanner: false,
      shouldShowList: false,
      shouldPlaySound: false,
    });
    await expect(
      handler?.handleNotification(notification('n', 't2')),
    ).resolves.toMatchObject({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
    });
  });
});
