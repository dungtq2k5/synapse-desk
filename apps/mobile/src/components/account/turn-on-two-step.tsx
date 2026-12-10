import { router, usePreventRemove } from 'expo-router';
import { CircleAlertIcon, ShieldCheckIcon } from 'lucide-react-native';
import { useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { useReach } from '@/components/auth/auth-screen';
import {
  BackupCodeList,
  ScanAndConfirm,
  useSetupSecret,
} from '@/components/auth/two-step-setup';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';

/**
 * Turning two-step on, signed in, as a pushed screen (the web's dialog): the
 * key first, as sign-in's setup has it, confirmed with a code; then the backup
 * codes, shown once. Back cancels until the code is confirmed; after it,
 * nothing leaves until the codes are saved.
 */
export function TurnOnTwoStep() {
  const auth = useAuth();
  const { secret, failed } = useSetupSecret();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const { reach, onFieldLayout, onInputLayout, onButtonLayout } = useReach();

  // The codes are shown once: Back waits for the box.
  usePreventRemove(codes !== null && !saved, () => undefined);

  if (codes) {
    return (
      <Screen
        above="Step 2 of 2"
        title="Save your backup codes"
        lead="If you lose your phone, each code lets you sign in once. This is the only time you’ll see them."
      >
        <BackupCodeList codes={codes} saved={saved} onSavedChange={setSaved} />
        <Button
          testID="codes-done"
          disabled={!saved}
          accessibilityState={{ disabled: !saved }}
          onPress={() => router.back()}
        >
          <Text>Done</Text>
        </Button>
      </Screen>
    );
  }

  return (
    <Screen
      above="Step 1 of 2"
      title="Turn on two-step verification"
      lead="Add this key to an authenticator app."
      reach={reach}
    >
      {failed ? (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t start setup</AlertTitle>
          <AlertDescription>{failed}</AlertDescription>
        </Alert>
      ) : (
        <ScanAndConfirm
          secret={secret}
          spaced
          onEnabled={(enabled) => {
            setCodes(enabled.codes);
            // Security shows it on, whenever the person goes back.
            void auth.refresh().catch((error: unknown) => {
              console.warn('Reading the account again failed', error);
            });
          }}
          onFieldLayout={onFieldLayout}
          onInputLayout={onInputLayout}
          onButtonLayout={onButtonLayout}
        />
      )}
    </Screen>
  );
}

/** The setup's column, as frame 465:1615 draws it: the shield, the step, the heading, its lead. */
function Screen({
  above,
  title,
  lead,
  reach = 0,
  children,
}: {
  above: string;
  title: string;
  lead: string;
  reach?: number;
  children: ReactNode;
}) {
  return (
    <KeyboardAwareScrollView
      testID="turn-on-two-step-screen"
      keyboardShouldPersistTaps="handled"
      bottomOffset={24 + reach}
      contentContainerClassName="gap-6 px-6 py-6"
    >
      <View className="gap-1.5">
        <View className="mb-3 size-10 items-center justify-center rounded-full bg-accent">
          <Icon
            as={ShieldCheckIcon}
            className="size-5 text-accent-foreground"
          />
        </View>
        <Text className="text-sm text-muted-foreground">{above}</Text>
        <Text role="heading" className="text-2xl font-semibold tracking-tight">
          {title}
        </Text>
        <Text className="text-muted-foreground">{lead}</Text>
      </View>
      {children}
    </KeyboardAwareScrollView>
  );
}
