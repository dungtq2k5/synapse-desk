import { ApiError, authControllerLoginV1 } from '@synapsedesk/api-client';
import { CircleAlertIcon, InfoIcon } from 'lucide-react-native';
import { type ComponentRef, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import type { SignInNotice } from '@/lib/auth';
import { deviceName } from '@/lib/session';
import { EMAIL, signInStep, type SignInStep } from '@/lib/sign-in';
import { AuthScreen } from './auth-screen';
import { Field } from './field';
import { PasswordInput } from './password-input';
import { RetryAlert } from './retry-alert';

type Failure =
  | { kind: 'credentials' }
  | { kind: 'throttled'; seconds: number | null }
  | { kind: 'frozen' }
  | { kind: 'other'; message: string };

/** The first leg: email and password, with why the person is here. */
export function CredentialsForm({
  notice,
  email,
  onEmail,
  onAnswer,
}: {
  notice: SignInNotice;
  email: string;
  onEmail: (email: string) => void;
  onAnswer: (step: SignInStep) => void;
}) {
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ email?: string; password?: string }>(
    {},
  );
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<ComponentRef<typeof TextInput>>(null);
  const passwordRef = useRef<ComponentRef<typeof TextInput>>(null);

  const submit = async () => {
    const found = {
      email: EMAIL.test(email.trim())
        ? undefined
        : 'Enter an email address like name@company.com.',
      password: password ? undefined : 'Enter your password.',
    };
    setErrors(found);
    if (found.email) return emailRef.current?.focus();
    if (found.password) return passwordRef.current?.focus();

    setBusy(true);
    setFailure(null);
    try {
      const answer = await authControllerLoginV1({
        email: email.trim(),
        password,
        deviceName: deviceName(),
      });
      if (!answer.data) throw new Error('The sign-in answer had no data');
      onAnswer(signInStep(answer.data));
    } catch (error) {
      setBusy(false);
      setFailure(failureOf(error));
    }
  };

  return (
    <AuthScreen title="Sign in" lead="Use your work email and password.">
      <NoticeAlert notice={notice} />
      {failure?.kind === 'credentials' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Email or password is incorrect</AlertTitle>
          <AlertDescription>Check both and try again.</AlertDescription>
        </Alert>
      )}
      {failure?.kind === 'throttled' && (
        <RetryAlert
          title="Too many sign-in attempts"
          what="sign-in is paused"
          seconds={failure.seconds}
          onOver={() => setFailure(null)}
        />
      )}
      {failure?.kind === 'frozen' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>This organization can’t be opened</AlertTitle>
          <AlertDescription>
            Contact support to restore access.
          </AlertDescription>
        </Alert>
      )}
      {failure?.kind === 'other' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t sign in</AlertTitle>
          <AlertDescription>{failure.message}</AlertDescription>
        </Alert>
      )}

      <View className="gap-5">
        <Field label="Email" error={errors.email}>
          <Input
            ref={emailRef}
            testID="email"
            accessibilityLabel="Email"
            invalid={Boolean(errors.email)}
            autoComplete="email"
            textContentType="username"
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="name@company.com"
            returnKeyType="next"
            onSubmitEditing={() => passwordRef.current?.focus()}
            value={email}
            onChangeText={onEmail}
          />
        </Field>
        <Field label="Password" error={errors.password}>
          <PasswordInput
            ref={passwordRef}
            testID="password"
            accessibilityLabel="Password"
            invalid={Boolean(errors.password)}
            autoComplete="current-password"
            textContentType="password"
            returnKeyType="go"
            onSubmitEditing={() => void submit()}
            value={password}
            onChangeText={setPassword}
          />
        </Field>
        <Button
          testID="sign-in"
          disabled={busy}
          accessibilityState={{ busy, disabled: busy }}
          onPress={() => void submit()}
        >
          <Text>{busy ? 'Signing in…' : 'Sign in'}</Text>
        </Button>
      </View>
    </AuthScreen>
  );
}

/** Which refusal the sign-in answer was, read from its status and data. */
export function failureOf(error: unknown): Failure {
  if (error instanceof ApiError && error.status === 401)
    return { kind: 'credentials' };
  if (error instanceof ApiError && error.status === 429) {
    return { kind: 'throttled', seconds: error.retryAfterSeconds };
  }
  // A frozen organization, for any cause: the refusal says so as data.
  if (error instanceof ApiError && error.organizationStatus === 'FROZEN')
    return { kind: 'frozen' };
  return {
    kind: 'other',
    message:
      error instanceof ApiError
        ? error.message
        : 'Check your connection and try again.',
  };
}

function NoticeAlert({ notice }: { notice: SignInNotice }) {
  switch (notice) {
    case 'session-ended':
      return (
        <Alert variant="info" icon={InfoIcon}>
          <AlertTitle>Your session ended</AlertTitle>
          <AlertDescription>
            Sign in again to pick up where you left off.
          </AlertDescription>
        </Alert>
      );
    case 'signed-out':
      return (
        <Alert variant="info" icon={InfoIcon}>
          <AlertTitle>You’ve signed out</AlertTitle>
        </Alert>
      );
    default:
      return null;
  }
}
