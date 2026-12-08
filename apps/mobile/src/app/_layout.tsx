import '../global.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { CircleAlertIcon } from 'lucide-react-native';
import { useState } from 'react';
import { ActivityIndicator, LogBox, View } from 'react-native';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { AuthProvider, useAuth } from '@/lib/auth';
import { RealtimeProvider } from '@/lib/realtime';
import { useOpenTappedNotification, usePushRegistration } from '@/lib/use-push';
// Registers the session fetcher as every generated call's default, before any call.
import '@/lib/session';

// NativeWind wraps React Native's ImageBackground when it loads, which React
// Native now reports as deprecated; the app uses no ImageBackground. Shown,
// the development warning box sits over the menu's Sign out button.
LogBox.ignoreLogs(['ImageBackground is deprecated']);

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
 * Signed in, the app with its socket; signed out, sign-in. While the launch check runs, a
 * spinner; when the gateway didn't answer it, the error and "Try again".
 */
function Screens() {
  const { state, check } = useAuth();
  const signedIn = state.status === 'signed-in';
  usePushRegistration(signedIn);
  useOpenTappedNotification(signedIn);

  if (state.status === 'checking') {
    return (
      <View className="flex-1 items-center justify-center bg-background">
        <ActivityIndicator accessibilityLabel="Loading" />
      </View>
    );
  }
  if (state.status === 'unreachable') {
    return (
      <SafeAreaView className="flex-1 gap-6 bg-background px-4 py-12">
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t reach SynapseDesk</AlertTitle>
          <AlertDescription>{state.message}</AlertDescription>
        </Alert>
        <Button onPress={() => void check()}>
          <Text>Try again</Text>
        </Button>
      </SafeAreaView>
    );
  }

  const stack = (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="index" />
        <Stack.Screen name="requests" />
        <Stack.Screen name="tickets/[ticketId]" />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="sign-in" />
      </Stack.Protected>
    </Stack>
  );
  return signedIn ? <RealtimeProvider>{stack}</RealtimeProvider> : stack;
}
