import type { BottomTabBarProps } from 'expo-router/js-tabs';
import {
  BellIcon,
  BookOpenIcon,
  InboxIcon,
  MessageCircleIcon,
  UserIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { Pressable, View } from 'react-native';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useUnreadCount } from '@/lib/notifications';
import { cn } from '@/lib/utils';

/**
 * `label` is the tab's text; `name` is what it's read aloud as, which
 * contains the label so a spoken command finds it.
 */
type Destination = { label: string; name: string; icon: LucideIcon };

/** The five destinations, by route name. The tabs layout sets their order. */
const DESTINATIONS: Record<string, Destination> = {
  index: { label: 'Ask', name: 'Ask', icon: MessageCircleIcon },
  requests: { label: 'Requests', name: 'My requests', icon: InboxIcon },
  notifications: {
    label: 'Alerts',
    name: 'Alerts, notifications',
    icon: BellIcon,
  },
  knowledge: { label: 'Knowledge', name: 'Knowledge', icon: BookOpenIcon },
  account: { label: 'Account', name: 'Account', icon: UserIcon },
};

/**
 * The bar's destination for a tabs route.
 *
 * @throws Error naming a route the bar has no destination for.
 * @example destinationOf('requests').name // 'My requests'
 */
export function destinationOf(name: string): Destination {
  const destination = DESTINATIONS[name];
  if (!destination) {
    throw new Error(`The tabs have a route with no destination: ${name}`);
  }
  return destination;
}

/**
 * The unread count as the Notifications badge shows it: hidden at none,
 * "99+" past 99, as the web's bell.
 *
 * @example badgeText(3) // '3'
 * @example badgeText(120) // '99+'
 */
export function badgeText(count: number | undefined): string | null {
  if (!count || count <= 0) return null;
  return count > 99 ? '99+' : String(count);
}

/**
 * The app's navigation: an Android navigation bar with the five
 * destinations under short labels that fit a 360 dp phone ("Requests",
 * "Alerts"), each read aloud by a name that contains its label; the
 * current one on the accent indicator, and the unread count
 * on Notifications. Drawn above the system's gesture inset. The tabs layout
 * passes it its state; a pushed screen sits above the tabs, so it hides the
 * bar by covering it.
 */
export function NavBar({
  state,
  emitter,
  navigateToTab,
  insets,
}: BottomTabBarProps) {
  const unread = badgeText(useUnreadCount() ?? undefined);

  return (
    <View
      role="tablist"
      className="flex-row border-t border-border bg-background"
      style={{ paddingBottom: insets.bottom }}
    >
      {state.routes.map((route, index) => {
        const destination = destinationOf(route.name);
        const current = state.index === index;
        const badge = route.name === 'notifications' ? unread : null;
        const open = () => {
          const event = emitter.emit({
            type: 'tabPress',
            target: route.key,
            canPreventDefault: true,
          });
          if (!current && !event.defaultPrevented) {
            navigateToTab(route.key);
          }
        };
        return (
          <Pressable
            key={route.key}
            testID={`tab-${route.name}`}
            role="tab"
            accessibilityState={{ selected: current }}
            accessibilityLabel={
              badge ? `${destination.name}, ${badge} unread` : destination.name
            }
            onPress={open}
            className="min-w-0 flex-1 items-center gap-1 pb-4 pt-3"
          >
            <View
              testID={`tab-${route.name}-highlight`}
              // Without a color, Android keeps no view for it. One made again
              // after the theme changed is square: the radius isn't applied.
              collapsable={false}
              className={cn(
                'h-8 w-14 items-center justify-center rounded-full',
                current && 'bg-accent',
              )}
            >
              <Icon
                as={destination.icon}
                size={20}
                className={
                  current ? 'text-accent-foreground' : 'text-muted-foreground'
                }
              />
              {badge && (
                <View className="absolute left-[30px] top-0.5 h-4 min-w-4 items-center justify-center rounded-full border-[1.5px] border-background bg-destructive px-1">
                  <Text className="text-[10px] font-medium leading-4 text-destructive-foreground">
                    {badge}
                  </Text>
                </View>
              )}
            </View>
            <Text
              numberOfLines={1}
              // Five labels fit a 360 dp phone up to this font scale.
              maxFontSizeMultiplier={1.15}
              className={cn(
                'text-xs font-medium tracking-[0.12px]',
                current ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              {destination.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
