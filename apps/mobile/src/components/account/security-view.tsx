import { useOrganizationsControllerGetV1 } from '@synapsedesk/api-client';
import { useRef, type ComponentRef } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { PageTitle } from '@/components/shell/page-title';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { PasswordSection } from './password-section';
import { SessionsSection } from './sessions-section';
import { TwoStepSection } from './two-step-section';

/** Where a screen pushed from Security goes back to. */
export const SECURITY_TRAIL = { label: 'Security', href: '/security' } as const;

/**
 * The Security screen, as the web's page: the password, two-step
 * verification (which the organization may require), and where the person
 * is signed in.
 */
export function SecurityView() {
  const auth = useAuth();
  const scroll = useRef<ComponentRef<typeof KeyboardAwareScrollView>>(null);
  const setPassword = useRef<ComponentRef<typeof View>>(null);
  // The same organization the web's page reads, for whether it requires two-step.
  const organization = useOrganizationsControllerGetV1({
    query: { retry: false },
  }).data?.data;
  if (auth.state.status !== 'signed-in') return null;
  const { me } = auth.state;

  return (
    <KeyboardAwareScrollView
      ref={scroll}
      testID="security"
      keyboardShouldPersistTaps="handled"
      bottomOffset={24}
      contentContainerClassName="gap-4 p-4"
    >
      <View className="gap-1">
        <PageTitle>Security</PageTitle>
        <Text className="text-sm text-muted-foreground">
          Your password, two-step verification and where you’re signed in.
        </Text>
      </View>
      <PasswordSection
        email={me.user.email}
        hasPassword={me.hasPassword}
        setPasswordRef={setPassword}
      />
      <TwoStepSection
        enabled={me.user.isTwoFactorEnabled}
        required={organization?.enforceTwoFactor ?? false}
        organizationName={
          organization?.name ?? me.organizationName ?? 'Your organization'
        }
        hasPassword={me.hasPassword}
        onSetPassword={() => {
          // To the button itself, as the web's link does.
          scroll.current?.scrollTo({ y: 0, animated: true });
          if (setPassword.current) {
            AccessibilityInfo.sendAccessibilityEvent(
              setPassword.current,
              'focus',
            );
          }
        }}
      />
      <SessionsSection />
    </KeyboardAwareScrollView>
  );
}
