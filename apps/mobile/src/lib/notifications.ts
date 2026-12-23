import {
  getNotificationsControllerUnreadCountV1QueryKey,
  notificationsControllerArchiveV1,
  notificationsControllerMarkManyReadV1,
  notificationsControllerMarkReadV1,
  useNotificationsControllerUnreadCountV1,
  type ApiResponseMarkReadResponseDto,
  type ApiResponseUnreadCountResponseDto,
  type UnreadCountResponseDto,
  type NotificationResponseDto,
} from '@synapsedesk/api-client';
import {
  NotificationResourceType,
  type NotificationType,
} from '@synapsedesk/contracts';
import { newer } from '@synapsedesk/client-logic';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { Href } from 'expo-router';
import {
  ArrowLeftRightIcon,
  CircleDotIcon,
  CreditCardIcon,
  FlagIcon,
  GaugeIcon,
  MessageSquareIcon,
  ReceiptIcon,
  SparklesIcon,
  UserPlusIcon,
  WebhookIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { AccessibilityInfo } from 'react-native';

/** Every notifications query (the feed, the count) starts with this, as on the web. */
export const NOTIFICATIONS = '/api/v1/notifications';

/** Each notification type's icon, beside the labels `NOTIFICATION_TYPE_DISPLAY` holds. */
export const NOTIFICATION_ICONS: Record<NotificationType, LucideIcon> = {
  'ticket.assigned': UserPlusIcon,
  'ticket.reassigned': ArrowLeftRightIcon,
  'ticket.escalated': FlagIcon,
  'ticket.status_changed': CircleDotIcon,
  'ticket.message_created': MessageSquareIcon,
  'quota.threshold': SparklesIcon,
  'limit.threshold': GaugeIcon,
  'billing.payment_failed': CreditCardIcon,
  'billing.plan_changed': ReceiptIcon,
  'webhook.endpoint_disabled': WebhookIcon,
};

/**
 * Where opening a notification goes in the app: a ticket's opens its request,
 * by id. Anything else has no screen here, so it only marks read.
 *
 * @example notificationRoute({ resourceType: 'TICKET', resourceId: '0b6c…' }) // '/tickets/0b6c…'
 */
export function notificationRoute(
  notification: Pick<NotificationResponseDto, 'resourceType' | 'resourceId'>,
): Href | null {
  const { resourceType, resourceId } = notification;
  return resourceType === NotificationResourceType.TICKET && resourceId
    ? `/tickets/${resourceId}`
    : null;
}

/**
 * The server's unread count and when it was counted, or `null` before it's
 * known. Never counted here.
 */
export function useUnread(): UnreadCountResponseDto | null {
  const query = useNotificationsControllerUnreadCountV1({
    query: {
      staleTime: Infinity,
      // EVERY write to the count goes through this, a refetch and each
      // `setQueryData` alike: whichever arrives, the newer count stays.
      structuralSharing: (held: unknown, fetched: unknown) =>
        newer(
          (held as ApiResponseUnreadCountResponseDto | undefined)?.data
            ?.countedAt,
          (fetched as ApiResponseUnreadCountResponseDto | undefined)?.data
            ?.countedAt,
        )
          ? fetched
          : held,
    },
  });
  return query.data?.data ?? null;
}

/** {@link useUnread}'s number alone. */
export function useUnreadCount(): number | null {
  return useUnread()?.count ?? null;
}

/**
 * Puts the server's count in the cache, from the socket or a write's answer.
 * The query's `structuralSharing` keeps the held count if it's newer.
 */
export function setCount(
  queryClient: QueryClient,
  count: number,
  countedAt?: string,
): void {
  queryClient.setQueryData<ApiResponseUnreadCountResponseDto>(
    getNotificationsControllerUnreadCountV1QueryKey(),
    (old) => ({
      success: true,
      statusCode: 200,
      message: 'OK',
      warning: null,
      ...old,
      data: { count, countedAt: countedAt ?? '' },
    }),
  );
}

/** The feed, fetched again; the count is left alone. */
export function refetchLists(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({
    predicate: ({ queryKey }) => queryKey[0] === NOTIFICATIONS,
  });
}

/**
 * Reading and archiving. Each write's answer carries the server's unread
 * count, which the badge takes; the feed is fetched again. A failure sets
 * `failed`, which the feed shows as one line (the web's toast) until the
 * next write.
 */
export function useNotificationActions() {
  const queryClient = useQueryClient();
  const [failed, setFailed] = useState(false);

  const settle = useCallback(
    (answer: ApiResponseMarkReadResponseDto) => {
      if (answer.data) {
        setCount(queryClient, answer.data.unreadCount, answer.data.countedAt);
      }
      refetchLists(queryClient);
    },
    [queryClient],
  );
  const run = useCallback(
    async (
      write: () => Promise<ApiResponseMarkReadResponseDto | undefined>,
      said?: string,
    ) => {
      setFailed(false);
      try {
        const answer = await write();
        if (answer) settle(answer);
        if (said) AccessibilityInfo.announceForAccessibility(said);
      } catch {
        setFailed(true);
        refetchLists(queryClient);
      }
    },
    [settle, queryClient],
  );

  return {
    failed,
    markRead: useCallback(
      (id: string, quiet = false) =>
        run(
          () => notificationsControllerMarkReadV1(id, {}),
          quiet ? undefined : 'Marked as read',
        ),
      [run],
    ),
    archive: useCallback(
      (id: string) =>
        run(() => notificationsControllerArchiveV1(id, {}), 'Archived'),
      [run],
    ),
    markManyRead: useCallback(
      (ids: string[]) =>
        ids.length === 0
          ? Promise.resolve()
          : run(
              () => notificationsControllerMarkManyReadV1({ ids }),
              'Marked as read',
            ),
      [run],
    ),
    /** Everything the count `countedAt` belongs to; a newer one stays unread. */
    markAllRead: useCallback(
      (countedAt: string) =>
        run(
          () =>
            notificationsControllerMarkManyReadV1({
              all: true,
              before: countedAt,
            }),
          'Marked as read',
        ),
      [run],
    ),
    /** Several at once; there's no bulk archive, so each is archived. */
    archiveMany: useCallback(
      (ids: string[]) =>
        run(async () => {
          // ponytail: one request per item, there's no bulk archive route; the
          // selection is capped (MAX_SELECTION) so this stays a handful.
          const answers = await Promise.all(
            ids.map((id) => notificationsControllerArchiveV1(id, {})),
          );
          return answers.at(-1);
        }, 'Archived'),
      [run],
    ),
  };
}

/**
 * Everything about a ticket, read: it's on screen, so it's been seen. The
 * answer's count goes to the badge. Quiet: a failure changes nothing shown.
 */
export function useMarkTicketNotificationsRead() {
  const queryClient = useQueryClient();
  return useCallback(
    (ticketId: string) => {
      void notificationsControllerMarkManyReadV1({
        resourceType: NotificationResourceType.TICKET,
        resourceId: ticketId,
      })
        .then((answer) => {
          if (!answer.data?.updated) return;
          setCount(queryClient, answer.data.unreadCount, answer.data.countedAt);
          refetchLists(queryClient);
        })
        .catch(() => undefined);
    },
    [queryClient],
  );
}
