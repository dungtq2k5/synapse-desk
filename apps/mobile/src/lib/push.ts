import {
  notificationsControllerForgetDeviceV1,
  notificationsControllerRegisterDeviceV1,
} from '@synapsedesk/api-client';
import { NotificationResourceType } from '@synapsedesk/contracts';
import type { Href } from 'expo-router';
import {
  getDevicePushTokenAsync,
  getPermissionsAsync,
  requestPermissionsAsync,
  unregisterForNotificationsAsync,
  type Notification,
  type NotificationResponse,
} from 'expo-notifications';
import { deviceName } from './session';

/** This install's row in `/notifications/devices`, once registered this session. */
let registeredId: string | null = null;

/**
 * Registers this phone's FCM token for the signed-in person's pushes, when
 * notifications are allowed: `POST /notifications/devices`, which keys the row
 * by the token, so registering again (each launch, a new token) updates it.
 * `ask` shows Android's permission prompt when the person hasn't answered it
 * yet; it's passed only after the first request is sent, when a reply is
 * what they're waiting for. Returns whether this phone now receives pushes.
 *
 * @throws ApiError or Error when the token or the call fails.
 * @example await registerForPush({ ask: true }); // after Ask's first question
 */
export async function registerForPush({
  ask,
}: {
  ask: boolean;
}): Promise<boolean> {
  let permission = await getPermissionsAsync();
  if (!permission.granted && ask && permission.canAskAgain) {
    permission = await requestPermissionsAsync();
  }
  if (!permission.granted) return false;
  const token = await getDevicePushTokenAsync();
  if (typeof token.data !== 'string') {
    throw new Error(`An FCM token was expected, got ${token.type}`);
  }
  await registerToken(token.data);
  return true;
}

/**
 * Registers `token` for the signed-in person: on registration, and when FCM
 * rotates it.
 *
 * @example await registerToken(event.data);
 */
export async function registerToken(token: string): Promise<void> {
  const answer = await notificationsControllerRegisterDeviceV1({
    token,
    platform: 'ANDROID',
    deviceName: deviceName(),
  });
  if (!answer.data) throw new Error('The device registration had no data');
  registeredId = answer.data.id;
}

/**
 * Removes this phone from the person's pushes, before their session ends: a
 * signed-out phone gets nobody's replies. Nothing to do when this session
 * never registered it. Never throws, so sign-out is never blocked: when the
 * gateway refuses or can't be reached, the cause is logged and the phone's
 * FCM token is deleted instead, so the row left behind reaches nothing.
 */
export async function forgetDevice(): Promise<void> {
  const id = registeredId;
  if (!id) return;
  try {
    await notificationsControllerForgetDeviceV1(id);
    registeredId = null;
  } catch (error) {
    console.warn('Removing this phone from pushes failed', error);
    await dropPushToken();
  }
}

/**
 * Deletes this phone's FCM token, so no push sent to it arrives: for a
 * session that ended on its own, which can no longer remove its row. The
 * next registration gets a new token. A failure is logged, never thrown.
 */
export async function dropPushToken(): Promise<void> {
  registeredId = null;
  try {
    await unregisterForNotificationsAsync();
  } catch (error) {
    console.warn('Deleting this phone’s FCM token failed', error);
  }
}

/**
 * Where a notification leads: a ticket's push opens its request. Any other
 * notification opens nothing.
 *
 * @example notificationTarget(notification) // '/tickets/0b6c…'
 */
export function notificationTarget(notification: Notification): Href | null {
  const data = notification.request.content.data as
    Record<string, unknown> | null | undefined;
  const id = data?.resourceId;
  if (
    data?.resourceType !== NotificationResourceType.TICKET ||
    typeof id !== 'string' ||
    !id
  ) {
    return null;
  }
  return `/tickets/${id}`;
}

/**
 * Where a tapped notification leads: a ticket's request, or the feed for any
 * other.
 *
 * @example tappedTarget(ticketReply) // { href: '/tickets/0b6c…', ticket: true }
 * @example tappedTarget(planChanged) // { href: '/notifications', ticket: false }
 */
export function tappedTarget(response: NotificationResponse): {
  href: Href;
  ticket: boolean;
} {
  const ticket = notificationTarget(response.notification);
  return ticket
    ? { href: ticket, ticket: true }
    : { href: '/notifications', ticket: false };
}

/**
 * Whether a push that arrives while the app is open shows as Android's
 * notification: on any screen but the request it's about, where the reply
 * arrives live instead.
 *
 * @example shownWhileOpen(notification, '/tickets/t1') // false for t1's reply
 */
export function shownWhileOpen(
  notification: Notification,
  pathname: string | null,
): boolean {
  return notificationTarget(notification) !== pathname;
}
