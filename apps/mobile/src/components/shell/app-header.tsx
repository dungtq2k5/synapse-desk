import { LIVE_PAUSED } from '@synapsedesk/client-logic';
import { type Href, router } from 'expo-router';
import { ArrowLeftIcon, InfoIcon } from 'lucide-react-native';
import { Pressable, View } from 'react-native';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useRealtime } from '@/lib/realtime';

/**
 * The bar above a screen. A top-level screen (one of the bar's five) shows
 * its name alone. A pushed screen names where it came from (`trail`) and
 * shows a back button, which goes back, or to `trail` when there's nothing
 * to go back to (opened from a notification); the trail goes there too.
 * Under it, a banner says "Live updates paused" while the connection is lost.
 * The realtime provider announces that: every screen has a banner of its own,
 * and each would be read out.
 *
 * @example <AppHeader page="Ask" />
 * @example <AppHeader trail={{ label: 'My requests', href: '/requests' }} page="#1042" />
 */
export function AppHeader({
  page,
  trail,
}: {
  page: string;
  trail?: { label: string; href: Href };
}) {
  const { lost } = useRealtime();

  const back = () => {
    if (!trail) return;
    if (router.canGoBack()) router.back();
    else router.navigate(trail.href);
  };

  return (
    <>
      <View className="h-14 flex-row items-center gap-2 border-b border-border px-4">
        {trail && (
          <>
            <Button
              testID="back"
              variant="ghost"
              size="icon"
              className="-ml-2"
              accessibilityLabel="Back"
              onPress={back}
            >
              <Icon as={ArrowLeftIcon} className="size-4" />
            </Button>
            <View className="mr-1 h-4 w-px bg-border" />
          </>
        )}
        <View className="min-w-0 flex-1 flex-row items-center gap-1">
          {trail && (
            <Pressable
              role="link"
              className="shrink-0"
              onPress={() => router.navigate(trail.href)}
            >
              <Text numberOfLines={1} className="text-sm text-muted-foreground">
                {trail.label} /
              </Text>
            </Pressable>
          )}
          <Text
            testID="page"
            numberOfLines={1}
            role="heading"
            className="min-w-0 shrink text-sm text-foreground"
          >
            {page}
          </Text>
        </View>
      </View>
      {lost && (
        // A banner, not a toast: it pushes the screen down instead of
        // covering the reply box and the bar, and goes when the socket's back.
        <View
          testID="live-paused"
          className="flex-row gap-2 border-b border-info-border bg-info-subtle px-4 py-2"
        >
          <Icon
            as={InfoIcon}
            className="mt-0.5 size-4 text-info-subtle-foreground"
          />
          <View className="min-w-0 flex-1">
            <Text className="text-sm font-medium text-info-subtle-foreground">
              {LIVE_PAUSED.title}
            </Text>
            <Text className="text-sm text-info-subtle-foreground">
              {LIVE_PAUSED.description}
            </Text>
          </View>
        </View>
      )}
    </>
  );
}
