import {
  ApiError,
  twoFactorAuthControllerAuthenticateV1,
} from '@synapsedesk/api-client';
import { TOTP_CODE_LENGTH } from '@synapsedesk/contracts';
import { serverMessage } from '@synapsedesk/client-logic';
import { CircleCheckIcon } from 'lucide-react-native';
import { type ComponentRef, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Text } from '@/components/ui/text';
import { deviceName } from '@/lib/session';
import { AuthScreen, useReach } from './auth-screen';
import { CodeSlots } from './code-slots';
import { Field } from './field';
import { RetryAlert } from './retry-alert';

/**
 * The two-step leg: a code from the app, or a backup code, and "remember this
 * device". A success may carry a `warning` (few backup codes left), which is
 * handed on, never dropped.
 */
export function TwoStepCode({
  justEnrolled,
  canRememberDevice = true,
  onSignedIn,
  onBack,
}: {
  /** Two-step setup just finished: say it's on. */
  justEnrolled: boolean;
  /** False for a Super Admin, who enters a code every time: no box. */
  canRememberDevice?: boolean;
  onSignedIn: (warning: string | null) => void;
  onBack: () => void;
}) {
  const [mode, setMode] = useState<'code' | 'backup'>('code');
  const [code, setCode] = useState('');
  const [backupCode, setBackupCode] = useState('');
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [throttled, setThrottled] = useState<{ seconds: number | null } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const backupRef = useRef<ComponentRef<typeof TextInput>>(null);
  const { reach, onFieldLayout, onInputLayout, onButtonLayout } = useReach();

  const verify = async (value: { code?: string; backupCode?: string }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setThrottled(null);
    try {
      const answer = await twoFactorAuthControllerAuthenticateV1({
        ...value,
        rememberDevice: canRememberDevice && remember,
        deviceName: deviceName(),
      });
      onSignedIn(answer.data?.warning ?? null);
    } catch (failure) {
      setBusy(false);
      if (failure instanceof ApiError && failure.status === 429) {
        setThrottled({ seconds: failure.retryAfterSeconds });
        return;
      }
      // Only a refusal says the code is wrong; otherwise nobody checked it.
      if (!(failure instanceof ApiError) || failure.status >= 500) {
        setError(serverMessage(failure));
        return;
      }
      setError(
        mode === 'code'
          ? 'That code is wrong or has expired. Enter the current code from your app.'
          : 'That backup code is wrong or has already been used.',
      );
      if (mode === 'code') setCode('');
      else backupRef.current?.focus();
    }
  };

  const submit = () => {
    if (mode === 'code' && code.length === TOTP_CODE_LENGTH)
      void verify({ code });
    if (mode === 'backup' && backupCode.trim())
      void verify({ backupCode: backupCode.trim() });
  };

  const switchMode = () => {
    setMode(mode === 'code' ? 'backup' : 'code');
    setError(null);
  };

  return (
    <AuthScreen
      title="Two-step verification"
      reach={reach}
      lead={
        mode === 'code'
          ? `Enter the ${TOTP_CODE_LENGTH}-digit code from your authenticator app.`
          : 'Enter one of the backup codes you saved when you set up two-step verification.'
      }
    >
      {justEnrolled && (
        <Alert variant="success" icon={CircleCheckIcon}>
          <AlertTitle>Two-step verification is on</AlertTitle>
          <AlertDescription>
            You’ll enter a code from your authenticator app when you sign in.
          </AlertDescription>
        </Alert>
      )}
      {throttled && (
        <RetryAlert
          title="Too many attempts"
          what="verification is paused"
          seconds={throttled.seconds}
          onOver={() => setThrottled(null)}
        />
      )}

      <View className="gap-5">
        {mode === 'code' ? (
          <View className="gap-2" onLayout={onFieldLayout}>
            <CodeSlots
              onLayout={onInputLayout}
              value={code}
              onChange={setCode}
              onComplete={(value) => void verify({ code: value })}
              invalid={Boolean(error)}
            />
            {error && (
              <Text
                role="alert"
                accessibilityLiveRegion="assertive"
                className="text-sm text-destructive"
              >
                {error}
              </Text>
            )}
          </View>
        ) : (
          <Field
            onLayout={onFieldLayout}
            announce
            label="Backup code"
            description="Each code works once. Capitals and the dash are optional."
            error={error}
          >
            <Input
              ref={backupRef}
              onLayout={onInputLayout}
              testID="backup-code"
              accessibilityLabel="Backup code"
              invalid={Boolean(error)}
              autoCapitalize="characters"
              autoCorrect={false}
              placeholder="XXXXX-XXXXX"
              className="font-mono"
              autoFocus
              value={backupCode}
              onChangeText={setBackupCode}
              onSubmitEditing={submit}
            />
          </Field>
        )}

        {canRememberDevice ? (
          <View className="flex-row items-center gap-2">
            <Checkbox
              testID="remember-device"
              accessibilityLabel="Remember this device"
              checked={remember}
              onCheckedChange={setRemember}
            />
            <Label onPress={() => setRemember(!remember)}>
              Remember this device
            </Label>
          </View>
        ) : (
          <Text className="text-sm text-muted-foreground">
            Super Admins enter a code every time they sign in.
          </Text>
        )}

        <Button
          testID="verify"
          onLayout={onButtonLayout}
          disabled={busy}
          accessibilityState={{ busy, disabled: busy }}
          onPress={submit}
        >
          <Text>{busy ? 'Verifying…' : 'Verify'}</Text>
        </Button>
      </View>

      <View className="items-start gap-2">
        <Button variant="link" size="sm" className="px-0" onPress={switchMode}>
          <Text>
            {mode === 'code'
              ? 'Use a backup code instead'
              : 'Use your authenticator app instead'}
          </Text>
        </Button>
        <Button variant="link" size="sm" className="px-0" onPress={onBack}>
          <Text>Back to sign in</Text>
        </Button>
      </View>
    </AuthScreen>
  );
}
