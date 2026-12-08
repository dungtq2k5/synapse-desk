import { LogOutIcon } from 'lucide-react-native';
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { PageTitle } from '@/components/shell/page-title';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { initials } from '@/lib/format';

/**
 * The Account screen: who is signed in and to which organization, then Sign
 * out. A sign-out that fails leaves the person here, signed in, with the
 * reason under the button.
 */
export function AccountView() {
  const auth = useAuth();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (auth.state.status !== 'signed-in') return null;
  const { me } = auth.state;

  const signOut = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await auth.signOut();
    } catch {
      setBusy(false);
      setFailed(true);
    }
  };

  return (
    <View className="gap-4 p-4">
      <PageTitle>Account</PageTitle>
      <View className="gap-4">
        <View className="overflow-hidden rounded-xl border border-border bg-card">
          <View className="flex-row items-center gap-3 p-4">
            <View className="size-10 items-center justify-center rounded-full bg-secondary">
              <Text className="text-sm font-medium text-secondary-foreground">
                {initials(me.user.fullName)}
              </Text>
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <Text numberOfLines={1} className="font-medium">
                {me.user.fullName}
              </Text>
              <Text numberOfLines={1} className="text-sm text-muted-foreground">
                {me.user.email}
              </Text>
            </View>
          </View>
          {me.organizationName && (
            <View className="gap-0.5 border-t border-border px-4 py-3">
              <Text className="text-xs font-medium text-muted-foreground">
                Organization
              </Text>
              <Text numberOfLines={1}>{me.organizationName}</Text>
            </View>
          )}
        </View>

        <View className="gap-3">
          <Pressable
            testID="sign-out"
            role="button"
            disabled={busy}
            onPress={() => void signOut()}
            className="h-[52px] flex-row items-center gap-3 rounded-xl border border-border bg-card px-4 active:bg-accent"
          >
            <Icon as={LogOutIcon} className="size-4 text-foreground" />
            <Text>{busy ? 'Signing out…' : 'Sign out'}</Text>
          </Pressable>
          {failed && (
            <Text role="alert" className="text-sm text-destructive">
              Couldn’t sign out. Check your connection and try again.
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}
