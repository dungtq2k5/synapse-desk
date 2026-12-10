import type {
  NotificationResponseDto,
  NotificationResponseDtoPriority,
} from '@synapsedesk/api-client';
import { priorityLabel, relativeTime } from '@synapsedesk/client-logic';
import { router } from 'expo-router';
import {
  CircleAlertIcon,
  EllipsisIcon,
  TriangleAlertIcon,
  UserIcon,
} from 'lucide-react-native';
import { useColorScheme } from 'nativewind';
import { memo, useState } from 'react';
import { Pressable, View } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { MARK_DARK, MARK_LIGHT } from '@/components/brand/mark-svg';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Sheet, SheetAction } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { NOTIFICATION_ICONS, notificationRoute } from '@/lib/notifications';
import { cn } from '@/lib/utils';

/**
 * Who it's from, with what happened on it: a figure for a person (the app
 * has no directory to name them, as the web's end user hasn't), or the
 * system's mark; the type's icon on top.
 */
function NotificationAvatar({
  type,
  system,
}: {
  type: NotificationResponseDto['type'];
  system: boolean;
}) {
  const { colorScheme } = useColorScheme();
  return (
    <View aria-hidden className="relative shrink-0">
      {system ? (
        <View
          testID="system-mark"
          className="size-8 overflow-hidden rounded-md"
        >
          <SvgXml
            xml={colorScheme === 'dark' ? MARK_DARK : MARK_LIGHT}
            width={32}
            height={32}
          />
        </View>
      ) : (
        <View className="size-8 items-center justify-center rounded-full bg-secondary">
          <Icon as={UserIcon} className="size-3.5 text-secondary-foreground" />
        </View>
      )}
      <View className="absolute -bottom-1 -right-1 size-4 items-center justify-center rounded-full bg-background">
        <Icon
          as={NOTIFICATION_ICONS[type]}
          className="size-3 text-foreground"
        />
      </View>
    </View>
  );
}

/** "High priority" or "Critical", in words with an icon; nothing otherwise. */
function PriorityLabel({
  priority,
}: {
  priority: NotificationResponseDtoPriority;
}) {
  const label = priorityLabel(priority);
  if (!label) return null;
  const critical = priority === 'CRITICAL';
  return (
    <View
      className={cn(
        'flex-row items-center gap-1 rounded-full border px-2 py-0.5',
        critical
          ? 'border-destructive-border bg-destructive-subtle'
          : 'border-warning-border bg-warning-subtle',
      )}
    >
      <Icon
        as={critical ? CircleAlertIcon : TriangleAlertIcon}
        className={cn(
          'size-3',
          critical
            ? 'text-destructive-subtle-foreground'
            : 'text-warning-subtle-foreground',
        )}
      />
      <Text
        className={cn(
          'text-xs font-medium',
          critical
            ? 'text-destructive-subtle-foreground'
            : 'text-warning-subtle-foreground',
        )}
      >
        {label}
      </Text>
    </View>
  );
}

/**
 * What the row is read aloud as: its title first, as shown, then its state,
 * text, time, count and priority.
 */
export function spokenName(notification: NotificationResponseDto): string {
  return [
    notification.title,
    notification.readAt ? null : 'Unread',
    notification.body,
    relativeTime(notification.createdAt),
    notification.groupCount > 1 ? `${notification.groupCount} updates` : null,
    priorityLabel(notification.priority),
    notification.archivedAt ? 'Archived' : null,
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * One notification, as the web's feed row: pressing it marks it read and
 * opens its request, when it's about one; its actions in a sheet; and a
 * checkbox to select it. Its callbacks take the notification's id, so the
 * feed passes the same ones to every row, and a row renders again only when
 * its own props change.
 */
export const NotificationItem = memo(function NotificationItem({
  notification,
  onMarkRead,
  onArchive,
  selected,
  selectDisabled,
  onSelect,
}: {
  notification: NotificationResponseDto;
  /** `quiet`: opening it, which says nothing. */
  onMarkRead: (id: string, quiet?: boolean) => unknown;
  onArchive: (id: string) => unknown;
  selected: boolean;
  /** The selection is full: this one can't join it. */
  selectDisabled: boolean;
  onSelect: (id: string, selected: boolean) => void;
}) {
  const [actions, setActions] = useState(false);
  const unread = !notification.readAt;
  const critical = notification.priority === 'CRITICAL';
  const route = notificationRoute(notification);

  const open = () => {
    if (unread) void onMarkRead(notification.id, true);
    if (route) router.push(route);
  };
  const act = (action: () => void) => {
    setActions(false);
    action();
  };

  return (
    <View
      className={cn(
        'flex-row items-start gap-3 p-3',
        critical &&
          'border-l-[3px] border-l-destructive-border bg-destructive-subtle',
      )}
    >
      <View className="mt-2">
        <Checkbox
          accessibilityLabel={`Select ${notification.title}`}
          checked={selected}
          disabled={selectDisabled}
          onCheckedChange={(on) => onSelect(notification.id, on)}
        />
      </View>
      <Pressable
        testID={`notification-${notification.id}`}
        role={route ? 'link' : 'button'}
        accessibilityLabel={spokenName(notification)}
        onPress={open}
        className="min-w-0 flex-1 flex-row items-start gap-3 active:opacity-70"
      >
        <NotificationAvatar
          type={notification.type}
          system={!notification.actorId}
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            className={cn('text-sm', unread ? 'font-semibold' : 'font-medium')}
          >
            {notification.title}
          </Text>
          {notification.body && (
            <Text numberOfLines={2} className="text-sm text-muted-foreground">
              {notification.body}
            </Text>
          )}
          <View className="flex-row flex-wrap items-center gap-2">
            <Text className="text-xs text-muted-foreground">
              {relativeTime(notification.createdAt)}
            </Text>
            {notification.groupCount > 1 && (
              <View className="rounded-full bg-secondary px-1.5">
                <Text className="text-xs font-medium text-secondary-foreground">
                  {notification.groupCount}
                </Text>
              </View>
            )}
            <PriorityLabel priority={notification.priority} />
            {notification.archivedAt && (
              <View className="rounded-full border border-border px-1.5">
                <Text className="text-xs text-muted-foreground">Archived</Text>
              </View>
            )}
          </View>
        </View>
      </Pressable>
      <View className="items-end gap-2">
        {unread && (
          <View
            testID="unread-dot"
            className="mt-1 size-2 rounded-full bg-primary"
          />
        )}
        {(unread || !notification.archivedAt) && (
          <Button
            variant="ghost"
            size="icon"
            className="-mr-2 -mt-2"
            accessibilityLabel={`Actions for ${notification.title}`}
            onPress={() => setActions(true)}
          >
            <Icon as={EllipsisIcon} className="size-3.5" />
          </Button>
        )}
      </View>
      <Sheet
        title={notification.title}
        open={actions}
        onClose={() => setActions(false)}
      >
        {unread && (
          <SheetAction
            label="Mark as read"
            onPress={() => act(() => void onMarkRead(notification.id))}
          />
        )}
        {!notification.archivedAt && (
          <SheetAction
            label="Archive"
            onPress={() => act(() => void onArchive(notification.id))}
          />
        )}
      </Sheet>
    </View>
  );
});
