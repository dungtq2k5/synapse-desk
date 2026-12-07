import { type Href, router, usePathname } from 'expo-router';
import {
  InboxIcon,
  LogOutIcon,
  MessageCircleIcon,
  XIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { useState } from 'react';
import { Modal, Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { initials } from '@/lib/format';
import { cn } from '@/lib/utils';

const ITEMS: { label: string; href: Href; path: string; icon: LucideIcon }[] = [
  { label: 'Ask', href: '/', path: '/', icon: MessageCircleIcon },
  {
    label: 'My requests',
    href: '/requests',
    path: '/requests',
    icon: InboxIcon,
  },
];

/**
 * The web's phone sidebar, as a sheet from the left: the organization, the
 * end user's screens, and who is signed in, with sign-out. Tapping outside
 * it, the close button or the back gesture closes it.
 */
export function NavSheet({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const auth = useAuth();
  const pathname = usePathname();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (auth.state.status !== 'signed-in') return null;
  const { me } = auth.state;

  const go = (href: Href) => {
    onClose();
    router.navigate(href);
  };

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
    <Modal
      visible={open}
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View className="flex-1 flex-row">
        <SafeAreaView className="w-72 bg-sidebar">
          <View className="flex-1 gap-4 p-4">
            <View className="flex-row items-start gap-2">
              <View className="min-w-0 flex-1">
                <Text
                  numberOfLines={1}
                  className="font-medium text-sidebar-foreground"
                >
                  {me.organizationName ?? 'SynapseDesk'}
                </Text>
                <Text className="text-xs text-muted-foreground">
                  SynapseDesk
                </Text>
              </View>
              <Button
                variant="ghost"
                size="icon"
                accessibilityLabel="Close menu"
                onPress={onClose}
              >
                <Icon as={XIcon} className="size-4" />
              </Button>
            </View>

            <View className="gap-1">
              <Text className="px-2 text-xs text-muted-foreground">
                Support
              </Text>
              {ITEMS.map((item) => {
                const current = pathname === item.path;
                return (
                  <Pressable
                    key={item.path}
                    role="link"
                    accessibilityState={{ selected: current }}
                    onPress={() => go(item.href)}
                    className={cn(
                      'h-11 flex-row items-center gap-2 rounded-md px-2 active:bg-sidebar-accent',
                      current && 'bg-sidebar-accent',
                    )}
                  >
                    <Icon
                      as={item.icon}
                      className="size-4 text-sidebar-foreground"
                    />
                    <Text className="text-sm text-sidebar-foreground">
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View className="mt-auto gap-2">
              <View className="flex-row items-center gap-2 px-2">
                <View className="size-8 items-center justify-center rounded-full bg-secondary">
                  <Text className="text-xs font-medium text-secondary-foreground">
                    {initials(me.user.fullName)}
                  </Text>
                </View>
                <View className="min-w-0 flex-1">
                  <Text
                    numberOfLines={1}
                    className="text-sm font-medium text-sidebar-foreground"
                  >
                    {me.user.fullName}
                  </Text>
                  <Text
                    numberOfLines={1}
                    className="text-xs text-muted-foreground"
                  >
                    {me.user.email}
                  </Text>
                </View>
              </View>
              {failed && (
                <Text role="alert" className="px-2 text-sm text-destructive">
                  Couldn’t sign out. Check your connection and try again.
                </Text>
              )}
              <Button
                testID="sign-out"
                variant="ghost"
                className="justify-start px-2"
                disabled={busy}
                onPress={() => void signOut()}
              >
                <Icon as={LogOutIcon} className="size-4" />
                <Text>{busy ? 'Signing out…' : 'Sign out'}</Text>
              </Button>
            </View>
          </View>
        </SafeAreaView>
        <Pressable
          accessibilityLabel="Close menu"
          className="flex-1 bg-overlay"
          onPress={onClose}
        />
      </View>
    </Modal>
  );
}
