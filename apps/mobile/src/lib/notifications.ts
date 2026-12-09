import {
  getNotificationsControllerUnreadCountV1QueryKey,
  notificationsControllerArchiveV1,
  notificationsControllerMarkManyReadV1,
  notificationsControllerMarkReadV1,
  useNotificationsControllerUnreadCountV1,
  type ApiResponseMarkReadResponseDto,
  type ApiResponseUnreadCountResponseDto,
  type NotificationResponseDto,
} from '@synapsedesk/api-client';
import type { NotificationType } from '@synapsedesk/contracts';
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
  return resourceType === 'TICKET' && resourceId
    ? `/tickets/${resourceId}`
    : null;
}

/**
 * Whether an incoming count should replace the one held: the count arrives
 * three ways (a refetch, a write's answer, a socket event), in any order, so
 * the newest by when the server counted it wins. Equal means the same moment,
 * so the held one stays. A count without `countedAt` is applied.
 *
 * @example newer('2026-10-24T10:00:00.000002Z', '2026-10-24T10:00:00.000001Z') // false
 */
export function newer(
  held: string | null | undefined,
  incoming: string | null | undefined,
): boolean {
  if (!incoming || !held) return true;
  // One fixed-width UTC form, so text order is time order.
  return incoming > held;
}

/** The server's unread count, or `null` before it's known. Never counted here. */
export function useUnreadCount(): number | null {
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
  return query.data?.data?.count ?? null;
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
        resourceType: 'TICKET',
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
