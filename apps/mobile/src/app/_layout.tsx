import '../global.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useState } from 'react';
import { LogBox, View } from 'react-native';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import {
  LaunchSplash,
  Unreachable,
  useLaunchSplash,
} from '@/components/shell/launch';
import { announcingScreen } from '@/lib/announce';
import { AuthProvider, useAuth } from '@/lib/auth';
import { discardLeftovers } from '@/lib/dictation';
import { RealtimeProvider } from '@/lib/realtime';
import { applyStoredTheme } from '@/lib/theme';
import {
  useOpenTappedNotification,
  usePushRegistration,
  useScreenForPush,
} from '@/lib/use-push';
// Registers the session fetcher as every generated call's default, before any call.
import '@/lib/session';

// NativeWind wraps React Native's ImageBackground when it loads, which React
// Native now reports as deprecated; the app uses no ImageBackground. Shown,
// the development warning box sits over the navigation bar.
LogBox.ignoreLogs(['ImageBackground is deprecated']);

// The saved theme, before the first frame draws.
applyStoredTheme();

// Recordings a killed run left in the cache, before one can start.
discardLeftovers();

/**
 * The root: the theme's CSS, the keyboard's insets, the server-state cache,
 * the session, and the screens it allows.
 */
export default function RootLayout() {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <KeyboardProvider>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <Screens />
          <StatusBar style="auto" />
        </AuthProvider>
      </QueryClientProvider>
    </KeyboardProvider>
  );
}

/**
 * Signed in, the app with its socket; signed out, sign-in. While the launch
 * check runs, the splash (Android's, then the app's with a spinner); when the
 * gateway didn't answer it, the error and "Try again".
 */
function Screens() {
  const { state, check } = useAuth();
  const signedIn = state.status === 'signed-in';
  usePushRegistration(signedIn);
  useOpenTappedNotification(signedIn);
  useScreenForPush();
  const own = useLaunchSplash(state.status === 'checking');

  if (state.status === 'checking') {
    // Android's splash covers this until the app draws its own.
    return own ? <LaunchSplash /> : <View className="flex-1 bg-background" />;
  }
  if (state.status === 'unreachable') {
    return <Unreachable message={state.message} onRetry={() => void check()} />;
  }

  const stack = (
    <Stack
      screenOptions={{ headerShown: false }}
      screenLayout={announcingScreen}
    >
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="tickets/[ticketId]" />
        <Stack.Screen name="knowledge/[articleId]" />
        <Stack.Screen name="profile" />
        <Stack.Screen name="security" />
        <Stack.Screen name="two-step-on" />
        <Stack.Screen name="notification-settings" />
        <Stack.Screen name="new-ticket" />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="sign-in" />
      </Stack.Protected>
    </Stack>
  );
  return signedIn ? <RealtimeProvider>{stack}</RealtimeProvider> : stack;
}
