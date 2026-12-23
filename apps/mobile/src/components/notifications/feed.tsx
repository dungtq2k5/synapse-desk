import {
  ApiError,
  getNotificationsControllerUnreadCountV1QueryKey,
  notificationsControllerListV1,
  type NotificationResponseDto,
} from '@synapsedesk/api-client';
import {
  dayHeading,
  NOTIFICATION_GROUPS,
  NOTIFICATION_TYPE_DISPLAY,
  typesFor,
} from '@synapsedesk/client-logic';
import type { NotificationType } from '@synapsedesk/contracts';
import {
  keepPreviousData,
  useInfiniteQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { router } from 'expo-router';
import {
  ArchiveIcon,
  BellOffIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  FilterIcon,
  SearchXIcon,
  SettingsIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { Fragment, useCallback, useState, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  View,
} from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Sheet, SheetLabel, SheetOption } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import {
  NOTIFICATIONS,
  useNotificationActions,
  useUnread,
} from '@/lib/notifications';
import { cn } from '@/lib/utils';
import { NotificationItem } from './notification-item';

const PAGE = 20;
/**
 * The most a selection holds. There's no bulk archive, so archiving a
 * selection is one request per item.
 */
export const MAX_SELECTION = 50;

type Filters = {
  unreadOnly?: true;
  includeArchived?: true;
  type?: NotificationType;
};

/**
 * Every notification, newest first by cursor ("Load more"), under day
 * headings, with the web's filters and a selection for marking read or
 * archiving several at once. The type filter offers the Tickets types: the
 * other groups are an administrator's, which the app doesn't serve. Pulling
 * down reads it and the unread count again.
 */
export function NotificationFeed() {
  const unread = useUnread();
  const actions = useNotificationActions();
  const [filters, setFilters] = useState<Filters>({});
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [choosingType, setChoosingType] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);

  const queryClient = useQueryClient();
  const feedKey = [NOTIFICATIONS, 'feed', filters];
  const feed = useInfiniteQuery({
    queryKey: feedKey,
    queryFn: async ({ pageParam, signal }) => {
      const answer = await notificationsControllerListV1(
        { limit: PAGE, ...filters, cursor: pageParam },
        { signal },
      );
      if (!answer.data) throw new Error('No notifications');
      return answer.data;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) =>
      last.hasMore ? (last.nextCursor ?? undefined) : undefined,
    placeholderData: keepPreviousData,
  });
  const items = feed.data?.pages.flatMap((page) => page.items);

  /**
   * The next page, and what a failure says. A 400 on a page request is the
   * feed refusing the cursor it was sent (one it didn't issue): the list is
   * cut to its first page and read again, never appended to. Anything else,
   * that reread failing included, is a failed action, said in one line, and
   * never "more loaded".
   */
  const loadMore = async () => {
    setMoreFailed(false);
    const result = await feed.fetchNextPage();
    if (!result.isError) {
      const added = result.data?.pages.at(-1)?.items.length ?? 0;
      AccessibilityInfo.announceForAccessibility(`${added} more loaded`);
      return;
    }
    if (result.error instanceof ApiError && result.error.status === 400) {
      queryClient.setQueryData<InfiniteData<unknown, string | undefined>>(
        feedKey,
        (data) =>
          data && {
            pages: data.pages.slice(0, 1),
            pageParams: data.pageParams.slice(0, 1),
          },
      );
      const reread = await feed.refetch();
      if (!reread.isError) {
        AccessibilityInfo.announceForAccessibility(
          'The list was out of date, so it was reloaded from the top',
        );
        return;
      }
    }
    setMoreFailed(true);
    AccessibilityInfo.announceForAccessibility(
      'Couldn’t load more notifications',
    );
  };
  const filtered = Object.keys(filters).length > 0;

  const change = (next: Filters) => {
    setFilters(next);
    setSelected(new Set());
    setMoreFailed(false);
  };
  const toggle = useCallback(
    (id: string, on: boolean) =>
      setSelected((current) => {
        const next = new Set(current);
        if (on) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  const chooseType = (type: NotificationType | undefined) => {
    setChoosingType(false);
    change({ ...filters, type });
  };

  return (
    <ScrollView
      contentContainerClassName="gap-4 px-4 py-6"
      refreshControl={
        <RefreshControl
          refreshing={feed.isRefetching && !feed.isFetchingNextPage}
          onRefresh={() => {
            void feed.refetch();
            // Rows that arrived while the socket was down moved no count.
            void queryClient.invalidateQueries({
              queryKey: getNotificationsControllerUnreadCountV1QueryKey(),
            });
          }}
        />
      }
    >
      <View className="gap-2">
        <View className="gap-1">
          <Text
            role="heading"
            className="text-3xl font-semibold tracking-tight"
          >
            Notifications
          </Text>
          <Text
            accessibilityLiveRegion="polite"
            className="text-sm text-muted-foreground"
          >
            {unread !== null && `${unread.count} unread`}
          </Text>
        </View>
        <View className="flex-row flex-wrap items-center gap-2">
          {unread !== null && unread.count > 0 && (
            <Button
              variant="outline"
              size="sm"
              onPress={() => void actions.markAllRead(unread.countedAt)}
            >
              <Icon as={CheckCheckIcon} className="size-4" />
              <Text>Mark all as read</Text>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            role="link"
            onPress={() => router.push('/notification-settings')}
          >
            <Icon as={SettingsIcon} className="size-4" />
            <Text>Settings</Text>
          </Button>
        </View>
      </View>

      <View className="flex-row flex-wrap items-center gap-2">
        <FilterToggle
          label="Unread only"
          icon={FilterIcon}
          pressed={Boolean(filters.unreadOnly)}
          onPress={() =>
            change({
              ...filters,
              unreadOnly: filters.unreadOnly ? undefined : true,
            })
          }
        />
        <Button
          testID="type-filter"
          variant="outline"
          size="sm"
          accessibilityLabel={`Type: ${typeLabel(filters.type)}`}
          onPress={() => setChoosingType(true)}
        >
          <Text className="text-muted-foreground">Type:</Text>
          <Text>{typeLabel(filters.type)}</Text>
          <Icon as={ChevronDownIcon} className="size-4 text-muted-foreground" />
        </Button>
        <FilterToggle
          label="Show archived"
          icon={ArchiveIcon}
          pressed={Boolean(filters.includeArchived)}
          onPress={() =>
            change({
              ...filters,
              includeArchived: filters.includeArchived ? undefined : true,
            })
          }
        />
      </View>

      {actions.failed && (
        <Text role="alert" className="text-sm text-destructive">
          Couldn’t update those notifications. Try again in a moment.
        </Text>
      )}

      {selected.size > 0 && (
        <View
          role="toolbar"
          accessibilityLabel="Selected notifications"
          className="gap-2 rounded-lg bg-accent px-3 py-2"
        >
          <View accessibilityLiveRegion="polite">
            <Text className="text-sm font-medium text-accent-foreground">
              {selected.size} selected
            </Text>
            {selected.size >= MAX_SELECTION && (
              <Text className="text-xs text-accent-foreground">
                You can select up to {MAX_SELECTION} at a time.
              </Text>
            )}
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              onPress={() =>
                void actions
                  .markManyRead([...selected])
                  .then(() => setSelected(new Set()))
              }
            >
              <Icon as={CheckCheckIcon} className="size-4" />
              <Text>Mark as read</Text>
            </Button>
            <Button
              variant="outline"
              size="sm"
              onPress={() =>
                void actions
                  .archiveMany([...selected])
                  .then(() => setSelected(new Set()))
              }
            >
              <Icon as={ArchiveIcon} className="size-4" />
              <Text>Archive</Text>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onPress={() => setSelected(new Set())}
            >
              <Text>Clear</Text>
            </Button>
          </View>
        </View>
      )}

      {feed.isError && !items ? (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t load notifications</AlertTitle>
          <AlertDescription>
            Something went wrong on our side. Try again in a moment.
          </AlertDescription>
          <Button
            variant="outline"
            size="sm"
            className="mt-2 self-start"
            onPress={() => void feed.refetch()}
          >
            <Text>Try again</Text>
          </Button>
        </Alert>
      ) : !items ? (
        <ActivityIndicator accessibilityLabel="Loading notifications" />
      ) : items.length === 0 ? (
        filtered ? (
          <Empty
            icon={SearchXIcon}
            title="No notifications match"
            description="Try other filters, or clear them."
            action={
              <Button variant="outline" size="sm" onPress={() => change({})}>
                <Text>Clear filters</Text>
              </Button>
            }
          />
        ) : (
          <Empty
            icon={BellOffIcon}
            title="No notifications yet"
            description="When something needs you, like a ticket assigned to you, it shows up here."
          />
        )
      ) : (
        <>
          <View
            aria-busy={feed.isFetching || undefined}
            className="overflow-hidden rounded-lg border border-border bg-card"
          >
            {byDay(items).map(([day, group], index) => (
              <View key={day} accessibilityLabel={day}>
                <Text
                  role="heading"
                  className={cn(
                    'border-b border-border bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground',
                    index > 0 && 'border-t',
                  )}
                >
                  {day}
                </Text>
                {group.map((notification, row) => (
                  <Fragment key={notification.id}>
                    {row > 0 && <View className="h-px bg-border" />}
                    <NotificationItem
                      notification={notification}
                      selected={selected.has(notification.id)}
                      selectDisabled={
                        selected.size >= MAX_SELECTION &&
                        !selected.has(notification.id)
                      }
                      onSelect={toggle}
                      onMarkRead={actions.markRead}
                      onArchive={actions.archive}
                    />
                  </Fragment>
                ))}
              </View>
            ))}
          </View>
          {moreFailed && (
            <Text role="alert" className="text-center text-sm text-destructive">
              Couldn’t load more notifications. Try again in a moment.
            </Text>
          )}
          {feed.hasNextPage ? (
            <Button
              variant="outline"
              size="sm"
              className="self-center"
              disabled={feed.isFetchingNextPage}
              onPress={() => void loadMore()}
            >
              <Text>{moreFailed ? 'Try again' : 'Load more'}</Text>
            </Button>
          ) : (
            <Text className="text-center text-sm text-muted-foreground">
              That’s everything.
            </Text>
          )}
        </>
      )}

      <Sheet
        title="Type"
        open={choosingType}
        onClose={() => setChoosingType(false)}
      >
        <SheetOption
          label="All types"
          checked={!filters.type}
          onPress={() => chooseType(undefined)}
        />
        {NOTIFICATION_GROUPS.map((group) => {
          const types = typesFor(false).filter(
            (type) => NOTIFICATION_TYPE_DISPLAY[type].group === group,
          );
          if (types.length === 0) return null;
          return (
            <View key={group}>
              <SheetLabel>{group}</SheetLabel>
              {types.map((type) => (
                <SheetOption
                  key={type}
                  label={NOTIFICATION_TYPE_DISPLAY[type].label}
                  checked={filters.type === type}
                  onPress={() => chooseType(type)}
                />
              ))}
            </View>
          );
        })}
      </Sheet>
    </ScrollView>
  );
}

/** The type filter's value, as its trigger shows it. */
function typeLabel(type: NotificationType | undefined): string {
  return type ? NOTIFICATION_TYPE_DISPLAY[type].label : 'All types';
}

/**
 * The notifications under their day headings, in the order they came.
 *
 * @example byDay(items) // [['Today', […]], ['Yesterday', […]]]
 */
export function byDay(
  items: NotificationResponseDto[],
  now: Date = new Date(),
): [string, NotificationResponseDto[]][] {
  const days = new Map<string, NotificationResponseDto[]>();
  for (const item of items) {
    const day = dayHeading(item.createdAt, now);
    days.set(day, [...(days.get(day) ?? []), item]);
  }
  return [...days];
}

/** The web's outline toggle: a check while on, a primary border. */
function FilterToggle({
  label,
  icon,
  pressed,
  onPress,
}: {
  label: string;
  icon: LucideIcon;
  pressed: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      role="button"
      accessibilityState={{ selected: pressed }}
      aria-pressed={pressed}
      onPress={onPress}
      className={cn(
        'h-9 flex-row items-center gap-1.5 rounded-md border bg-background px-3 active:bg-accent',
        pressed ? 'border-primary' : 'border-input',
      )}
    >
      <Icon
        as={pressed ? CheckIcon : icon}
        className="size-3.5 text-foreground"
      />
      <Text className="text-sm font-medium">{label}</Text>
    </Pressable>
  );
}

function Empty({
  icon,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <View className="items-center gap-3 rounded-lg border border-dashed border-border px-6 py-16">
      <View className="size-10 items-center justify-center rounded-lg bg-muted">
        <Icon as={icon} className="size-5 text-muted-foreground" />
      </View>
      <Text role="heading" className="text-center font-medium">
        {title}
      </Text>
      <Text className="text-center text-sm text-muted-foreground">
        {description}
      </Text>
      {action}
    </View>
  );
}
