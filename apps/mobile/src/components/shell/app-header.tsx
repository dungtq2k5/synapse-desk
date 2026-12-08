import { type Href, router } from 'expo-router';
import { ArrowLeftIcon, InfoIcon } from 'lucide-react-native';
import { Pressable, View } from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useRealtime } from '@/lib/realtime';

/**
 * The bar above a screen. A top-level screen (one of the bar's five) shows
 * its name alone. A pushed screen names where it came from (`trail`) and
 * shows a back button, which goes back, or to `trail` when there's nothing
 * to go back to (opened from a notification); the trail goes there too.
 * Under it, "Live updates paused" while the socket that was ready is
 * reconnecting.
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
        <View className="px-4 pt-3">
          <Alert variant="info" icon={InfoIcon}>
            <AlertTitle>Live updates paused</AlertTitle>
            <AlertDescription>
              Reconnecting… New messages will appear when you’re back online.
            </AlertDescription>
          </Alert>
        </View>
      )}
    </>
  );
}
