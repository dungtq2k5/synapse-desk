import { type Href, router, useRootNavigationState } from 'expo-router';
import {
  addPushTokenListener,
  clearLastNotificationResponseAsync,
  useLastNotificationResponse,
} from 'expo-notifications';
import { useEffect, useRef } from 'react';
import { registerForPush, registerToken, tappedTarget } from './push';

/**
 * While signed in: this phone's FCM token registered for the person's pushes
 * when notifications are allowed (each launch, and again whenever FCM rotates
 * it). Never asks for permission here; Ask does, after the first question.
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
 * app. Signed out, it waits for sign-in, then opens; each tap opens once.
 *
 * In a development build, a tap that cold-starts the app opens it where it
 * was: the dev launcher starts first and the tap doesn't reach the app. A
 * release build opens the request.
 */
export function useOpenTappedNotification(signedIn: boolean): void {
  const response = useLastNotificationResponse();
  const ready = Boolean(useRootNavigationState()?.key);
  const opened = useRef<string | null>(null);

  useEffect(() => {
    if (!response || !signedIn || !ready) return;
    const id = response.notification.request.identifier;
    if (opened.current === id) return;
    opened.current = id;
    const target: Href | null = tappedTarget(response);
    void clearLastNotificationResponseAsync();
    if (target) router.push(target);
  }, [response, signedIn, ready]);
}
