import { router } from 'expo-router';
import {
  BellIcon,
  CheckIcon,
  ChevronRightIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  ShieldCheckIcon,
  SunIcon,
  UserIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { useState } from 'react';
import { Image, Pressable, View } from 'react-native';
import { PageTitle } from '@/components/shell/page-title';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { initials } from '@synapsedesk/client-logic';
import { cn } from '@/lib/utils';
import { useTheme, type Theme } from '@/lib/theme';

/**
 * The Account screen: who is signed in and to which organization, the
 * screens about the person (Profile, Security, Notification settings), the theme, then
 * Sign out. A sign-out that fails leaves the person here, signed in, with the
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
            <View className="size-10 items-center justify-center overflow-hidden rounded-full bg-secondary">
              {me.user.avatarUrl ? (
                <Image
                  testID="account-photo"
                  source={{ uri: me.user.avatarUrl }}
                  className="size-full"
                />
              ) : (
                <Text className="text-sm font-medium text-secondary-foreground">
                  {initials(me.user.fullName)}
                </Text>
              )}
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

        <View className="overflow-hidden rounded-xl border border-border bg-card">
          <ScreenRow
            testID="open-profile"
            icon={UserIcon}
            label="Profile"
            onPress={() => router.push('/profile')}
          />
          <ScreenRow
            testID="open-security"
            icon={ShieldCheckIcon}
            label="Security"
            onPress={() => router.push('/security')}
            divided
          />
          <ScreenRow
            testID="open-notification-settings"
            icon={BellIcon}
            label="Notification settings"
            onPress={() => router.push('/notification-settings')}
            divided
          />
        </View>

        <ThemeCard />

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

/** A row that opens one of the person's screens. */
function ScreenRow({
  testID,
  icon,
  label,
  onPress,
  divided = false,
}: {
  testID: string;
  icon: LucideIcon;
  label: string;
  onPress: () => void;
  divided?: boolean;
}) {
  return (
    <Pressable
      testID={testID}
      role="link"
      onPress={onPress}
      className={cn(
        'h-11 flex-row items-center gap-3 px-4 active:bg-accent',
        divided && 'border-t border-border',
      )}
    >
      <Icon as={icon} className="size-4 text-foreground" />
      <Text className="flex-1">{label}</Text>
      <Icon as={ChevronRightIcon} className="size-4 text-muted-foreground" />
    </Pressable>
  );
}

const THEMES: { theme: Theme; label: string; icon: LucideIcon }[] = [
  { theme: 'light', label: 'Light', icon: SunIcon },
  { theme: 'dark', label: 'Dark', icon: MoonIcon },
  { theme: 'system', label: 'System', icon: MonitorIcon },
];

/**
 * Light, Dark or System (the phone's own setting, the default): the check
 * moves to the chosen one, and the change is instant and kept on the phone.
 */
function ThemeCard() {
  const [current, choose] = useTheme();
  return (
    <View className="overflow-hidden rounded-xl border border-border bg-card">
      <Text className="px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">
        Theme
      </Text>
      <View role="radiogroup" aria-label="Theme">
        {THEMES.map(({ theme, label, icon }, index) => {
          const checked = theme === current;
          return (
            <Pressable
              key={theme}
              testID={`theme-${theme}`}
              role="radio"
              accessibilityState={{ checked }}
              onPress={() => choose(theme)}
              className={cn(
                'h-11 flex-row items-center gap-3 px-4 active:bg-accent',
                index > 0 && 'border-t border-border',
              )}
            >
              <Icon as={icon} className="size-4 text-foreground" />
              <Text className="flex-1">{label}</Text>
              {checked && (
                <Icon as={CheckIcon} className="size-4 text-foreground" />
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
