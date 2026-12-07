import { CircleAlertIcon, TriangleAlertIcon } from 'lucide-react-native';
import { useState } from 'react';
import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { useRealtimeStatus, type RealtimeStatus } from '@/lib/realtime';

const REALTIME_TEXT: Record<RealtimeStatus, string> = {
  connecting: 'Connecting to live updates…',
  ready: 'Live updates are on',
  refused: 'Live updates were refused',
  failed: 'Live updates couldn’t connect',
};

/**
 * Signed in: who, the realtime connection, a two-step warning when there is
 * one, and sign-out. The slice's screens replace it.
 */
export default function HomeScreen() {
  const auth = useAuth();
  const realtime = useRealtimeStatus();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  if (auth.state.status !== 'signed-in') return null;
  const { me, warning } = auth.state;

  const signOut = async () => {
    setBusy(true);
    setSignOutFailed(false);
    try {
      await auth.signOut();
    } catch {
      setBusy(false);
      setSignOutFailed(true);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-background">
      <View className="gap-6 px-4 py-12">
        <View className="gap-1.5">
          <Text
            role="heading"
            className="text-2xl font-semibold tracking-tight"
          >
            {me.user.fullName}
          </Text>
          <Text className="text-sm text-muted-foreground">{me.user.email}</Text>
          <Text
            testID="realtime-status"
            className="text-sm text-muted-foreground"
          >
            {REALTIME_TEXT[realtime]}
          </Text>
        </View>
        {warning && (
          <Alert variant="warning" icon={TriangleAlertIcon}>
            <AlertTitle>Few backup codes left</AlertTitle>
            <AlertDescription>{warning}</AlertDescription>
          </Alert>
        )}
        {signOutFailed && (
          <Alert variant="destructive" icon={CircleAlertIcon}>
            <AlertTitle>Couldn’t sign out</AlertTitle>
            <AlertDescription>
              Check your connection and try again.
            </AlertDescription>
          </Alert>
        )}
        <Button
          testID="sign-out"
          variant="outline"
          disabled={busy}
          onPress={() => void signOut()}
        >
          <Text>{busy ? 'Signing out…' : 'Sign out'}</Text>
        </Button>
      </View>
    </SafeAreaView>
  );
}
