import { router, usePathname, useRootNavigationState } from 'expo-router';
import {
  addPushTokenListener,
  clearLastNotificationResponseAsync,
  getPermissionsAsync,
  setNotificationHandler,
  useLastNotificationResponse,
} from 'expo-notifications';
import { useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  registerForPush,
  registerToken,
  shownWhileOpen,
  tappedTarget,
} from './push';

/** The screen on show, for the handler below, which runs outside React. */
let onScreen: string | null = null;

// A push while the app is open: Android's notification on any screen but
// the request it's about.
setNotificationHandler({
  handleNotification: (notification) => {
    const shown = shownWhileOpen(notification, onScreen);
    return Promise.resolve({
      shouldShowBanner: shown,
      shouldShowList: shown,
      shouldPlaySound: shown,
      shouldSetBadge: false,
    });
  },
});

/** Keeps the screen on show where the notification handler can read it. */
export function useScreenForPush(): void {
  const pathname = usePathname();
  useEffect(() => {
    onScreen = pathname;
  }, [pathname]);
}

/**
 * While signed in: this phone's FCM token registered for the person's pushes
 * when notifications are allowed (each launch, and again whenever FCM rotates
 * it). Never asks for permission here; the thread's card does, after a
 * question is sent.
 * A failure is logged and changes nothing on screen: pushes are an extra.
 */
export function usePushRegistration(signedIn: boolean): void {
  useEffect(() => {
    if (!signedIn) return;
    registerForPush({ ask: false }).catch((error: unknown) =>
      console.warn('Push registration failed', error),
    );
    const subscription = addPushTokenListener((token) => {
      if (typeof token.data !== 'string') return;
      registerToken(token.data).catch((error: unknown) =>
        console.warn('Push token update failed', error),
      );
    });
    return () => subscription.remove();
  }, [signedIn]);
}

/**
 * A tapped notification opens its request, from a cold start or a running
 * app; one that isn't a ticket's opens the feed. Signed out, it waits for
 * sign-in, then opens; each tap opens once. A tap that started the app puts
 * My requests under the request, so back lands on the list rather than
 * leaving the app.
 *
 * In a development build, a tap that cold-starts the app opens it where it
 * was: the dev launcher starts first and the tap doesn't reach the app. A
 * release build opens the request.
 */
export function useOpenTappedNotification(signedIn: boolean): void {
  const response = useLastNotificationResponse();
  const ready = Boolean(useRootNavigationState()?.key);
  const opened = useRef<string | null>(null);
  // Settled by the hook's first answer: a tap there is the one that started the app.
  const cold = useRef<boolean | null>(null);

  useEffect(() => {
    if (response === undefined) return;
    cold.current ??= response !== null;
    if (!response || !signedIn || !ready) return;
    const id = response.notification.request.identifier;
    if (opened.current === id) return;
    opened.current = id;
    const target = tappedTarget(response);
    void clearLastNotificationResponseAsync();
    const startedApp = cold.current;
    cold.current = false;
    if (!target.ticket) {
      router.navigate(target.href);
      return;
    }
    if (startedApp) router.navigate('/requests');
    router.push(target.href);
  }, [response, signedIn, ready]);
}

/**
 * Whether Android lets this app show notifications: `null` until known, then
 * read again each time the app comes back to the front, so turning them on
 * in Android settings shows on return. A failed read is logged and counts as
 * allowed, so nothing is dimmed on a guess.
 */
export function usePushAllowed(): boolean | null {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  useEffect(() => {
    const read = () =>
      getPermissionsAsync().then(
        (permission) => setAllowed(permission.granted),
        (error: unknown) => {
          console.warn('Reading the notification permission failed', error);
          setAllowed(true);
        },
      );
    void read();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void read();
    });
    return () => subscription.remove();
  }, []);
  return allowed;
}
