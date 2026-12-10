import * as SplashScreen from 'expo-splash-screen';
import { CircleAlertIcon } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Lockup } from '@/components/brand/lockup';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import splashIcon from '../../../assets/splash-icon.png';

/** How long Android's splash stays alone before the app's copy adds a spinner. */
export const SPLASH_ALONE_MS = 1000;

// Android's splash stays up until the launch check says where to go.
void SplashScreen.preventAutoHideAsync();

/**
 * Whether the app should draw its own copy of the splash: while the launch
 * check runs past {@link SPLASH_ALONE_MS}, Android's splash hands over to it
 * so a spinner can show; and on any later check (Try again), once Android's
 * is gone. Once a check is done, Android's splash goes.
 */
export function useLaunchSplash(checking: boolean): boolean {
  const [own, setOwn] = useState(false);
  useEffect(() => {
    if (!checking) {
      // Once Android's splash is gone, a later check (Try again) shows the app's.
      void SplashScreen.hideAsync().then(() => setOwn(true));
      return;
    }
    const timer = setTimeout(() => {
      setOwn(true);
      void SplashScreen.hideAsync();
    }, SPLASH_ALONE_MS);
    return () => clearTimeout(timer);
  }, [checking]);
  return checking && own;
}

/**
 * The splash as the app draws it, still checking who's signed in: the same
 * mark as Android's, with a spinner under it and no words.
 */
export function LaunchSplash() {
  return (
    <View className="flex-1 items-center justify-center gap-10 bg-background">
      <Image
        source={splashIcon}
        accessibilityIgnoresInvertColors
        // Drawn at once, as Android's splash it takes over from.
        fadeDuration={0}
        style={{ width: 160, height: 160 }}
      />
      <ActivityIndicator accessibilityLabel="Loading" />
    </View>
  );
}

/**
 * The launch check got no answer from the gateway: the lockup as on
 * sign-in, the error's own message, and Try again.
 */
export function Unreachable({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <View className="gap-8 px-4 py-12">
        <View className="items-center">
          <Lockup />
        </View>
        <View className="gap-6">
          <Alert variant="destructive" icon={CircleAlertIcon}>
            <AlertTitle>Couldn’t reach SynapseDesk</AlertTitle>
            <AlertDescription>{message}</AlertDescription>
          </Alert>
          <Button onPress={onRetry}>
            <Text>Try again</Text>
          </Button>
        </View>
      </View>
    </SafeAreaView>
  );
}
