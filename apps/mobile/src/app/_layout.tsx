import '../global.css';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { CircleAlertIcon } from 'lucide-react-native';
import { ActivityIndicator, View } from 'react-native';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { AuthProvider, useAuth } from '@/lib/auth';
// Registers the session fetcher as every generated call's default, before any call.
import '@/lib/session';

/** The root: the theme's CSS, the keyboard's insets, the session, and the screens it allows. */
export default function RootLayout() {
  return (
    <KeyboardProvider>
      <AuthProvider>
        <Screens />
        <StatusBar style="auto" />
      </AuthProvider>
    </KeyboardProvider>
  );
}

/**
 * Signed in, the app; signed out, sign-in. While the launch check runs, a
 * spinner; when the gateway didn't answer it, the error and "Try again".
 */
function Screens() {
  const { state, check } = useAuth();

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

  const signedIn = state.status === 'signed-in';
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="index" />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="sign-in" />
      </Stack.Protected>
    </Stack>
  );
}
