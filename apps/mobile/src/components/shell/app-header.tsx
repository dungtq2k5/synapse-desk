import { type Href, router } from 'expo-router';
import { InfoIcon, PanelLeftIcon } from 'lucide-react-native';
import { Fragment, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useRealtime } from '@/lib/realtime';
import { cn } from '@/lib/utils';
import { NavSheet } from './nav-sheet';

/**
 * The bar above a screen, as the web's phone header draws it: the menu
 * button, then where the person is. The last crumb is the current screen; the
 * others go back to theirs. Under it, "Live updates paused" while the socket
 * that was ready is reconnecting.
 *
 * @example <AppHeader crumbs={[{ label: 'My requests', href: '/requests' }, { label: '#1042' }]} />
 */
export function AppHeader({
  crumbs,
}: {
  crumbs: { label: string; href?: Href }[];
}) {
  const [menu, setMenu] = useState(false);
  const { lost } = useRealtime();

  return (
    <>
      <View className="h-14 flex-row items-center gap-2 border-b border-border px-2">
        <Button
          testID="open-menu"
          variant="ghost"
          size="icon"
          accessibilityLabel="Open menu"
          onPress={() => setMenu(true)}
        >
          <Icon as={PanelLeftIcon} className="size-4" />
        </Button>
        <View className="mr-1 h-4 w-px bg-border" />
        <View className="min-w-0 flex-1 flex-row items-center">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            const href = crumb.href;
            return (
              <Fragment key={crumb.label}>
                {index > 0 && (
                  <Text className="px-1.5 text-sm text-muted-foreground">
                    /
                  </Text>
                )}
                {href ? (
                  <Pressable
                    role="link"
                    className={cn('min-w-0', !last && 'shrink-0')}
                    onPress={() => router.navigate(href)}
                  >
                    <Text
                      numberOfLines={1}
                      className="text-sm text-muted-foreground"
                    >
                      {crumb.label}
                    </Text>
                  </Pressable>
                ) : (
                  <Text
                    numberOfLines={1}
                    role="heading"
                    className="min-w-0 shrink text-sm text-foreground"
                  >
                    {crumb.label}
                  </Text>
                )}
              </Fragment>
            );
          })}
        </View>
      </View>
      {lost && (
        <View className="px-4 pt-3">
          <Alert variant="info" icon={InfoIcon}>
            <AlertTitle>Live updates paused</AlertTitle>
            <AlertDescription>
              Reconnecting… New messages will appear when you’re back online.
            </AlertDescription>
          </Alert>
        </View>
      )}
      <NavSheet open={menu} onClose={() => setMenu(false)} />
    </>
  );
}
