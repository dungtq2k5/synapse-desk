import {
  authControllerLoginWithTenantV1,
  type TenantOptionResponseDto,
} from '@synapsedesk/api-client';
import { ChevronRightIcon, CircleAlertIcon } from 'lucide-react-native';
import { useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { deviceName } from '@/lib/session';
import { signInStep, type SignInStep } from '@synapsedesk/client-logic';
import { AuthScreen } from './auth-screen';

/** The email belongs to several organizations: pick the one to sign in to. */
export function ChooseOrganization({
  email,
  tenants,
  onAnswer,
  onBack,
}: {
  email: string;
  tenants: TenantOptionResponseDto[];
  onAnswer: (step: SignInStep) => void;
  onBack: () => void;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [failed, setFailed] = useState<TenantOptionResponseDto | null>(null);

  const choose = async (tenant: TenantOptionResponseDto) => {
    if (chosen !== null) return;
    setChosen(tenant.organizationId);
    setFailed(null);
    try {
      const answer = await authControllerLoginWithTenantV1({
        organizationId: tenant.organizationId,
        deviceName: deviceName(),
      });
      if (!answer.data) throw new Error('The sign-in answer had no data');
      onAnswer(signInStep(answer.data));
    } catch {
      setChosen(null);
      setFailed(tenant);
    }
  };

  return (
    <AuthScreen
      title="Choose an organization"
      lead={`${email.trim()} belongs to more than one organization. Choose the one to sign in to.`}
    >
      {failed && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t sign in to {failed.name}</AlertTitle>
          <AlertDescription>
            Try again, or choose another organization.
          </AlertDescription>
        </Alert>
      )}
      <View className="gap-2">
        {tenants.map((tenant) => {
          const busy = chosen === tenant.organizationId;
          return (
            <Button
              key={tenant.organizationId}
              variant="outline"
              // The chosen one spins; the others dim while it signs in.
              disabled={chosen !== null && !busy}
              accessibilityState={{ busy }}
              className="h-auto justify-between px-4 py-3"
              onPress={() => void choose(tenant)}
            >
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="font-medium">
                  {tenant.name}
                </Text>
                <Text
                  numberOfLines={1}
                  className="text-xs text-muted-foreground"
                >
                  {tenant.slug}
                </Text>
              </View>
              {busy ? (
                <ActivityIndicator accessibilityLabel="Signing in" />
              ) : (
                <Icon as={ChevronRightIcon} className="size-4" />
              )}
            </Button>
          );
        })}
      </View>
      <Button
        variant="link"
        size="sm"
        className="self-start px-0"
        onPress={onBack}
      >
        <Text>Back to sign in</Text>
      </Button>
    </AuthScreen>
  );
}
