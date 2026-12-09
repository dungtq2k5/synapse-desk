import { ApiError, authControllerLoginV1 } from '@synapsedesk/api-client';
import { CircleAlertIcon, InfoIcon } from 'lucide-react-native';
import { type ComponentRef, useRef, useState } from 'react';
import { openBrowserAsync } from 'expo-web-browser';
import { Pressable, TextInput, View } from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import type { SignInNotice } from '@/lib/auth';
import { WEB_URL } from '@/lib/gateway';
import { deviceName } from '@/lib/session';
import { EMAIL, signInStep, type SignInStep } from '@synapsedesk/client-logic';
import { cn } from '@/lib/utils';
import { AuthScreen } from './auth-screen';
import { Field } from './field';
import { GoogleButton } from './google-button';
import { OrDivider } from './or-divider';
import { PasswordInput } from './password-input';
import { RetryAlert } from './retry-alert';
import { useGoogleSignIn } from './use-google-sign-in';

type Failure =
  | { kind: 'credentials' }
  | { kind: 'throttled'; seconds: number | null }
  | { kind: 'frozen' }
  | { kind: 'other'; message: string };

/** The first leg: Google, or email and password, with why the person is here. */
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
  const google = useGoogleSignIn(onAnswer);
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
      <GoogleButton
        disabled={google.busy || busy}
        accessibilityState={{
          busy: google.busy,
          disabled: google.busy || busy,
        }}
        onPress={() => void google.start()}
      />
      <OrDivider />
      <NoticeAlert notice={notice} />
      {google.failed && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t sign in with Google</AlertTitle>
          <AlertDescription>
            Try again, or sign in with your email and password.
          </AlertDescription>
        </Alert>
      )}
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
        <Field
          label="Password"
          error={errors.password}
          labelAside={
            <WebLink path="/forgot-password" className="font-medium">
              Forgot password?
            </WebLink>
          }
        >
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
      <View className="flex-row flex-wrap items-center">
        <Text className="text-sm text-muted-foreground">
          Don’t have an account?{' '}
        </Text>
        <WebLink path="/sign-up" className="font-medium">
          Sign up
        </WebLink>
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

/**
 * A link to one of the web's own pages, opened in the system browser: the
 * pages a phone rarely needs, which the web already handles in full.
 */
function WebLink({
  path,
  className,
  children,
}: {
  path: '/forgot-password' | '/sign-up';
  className?: string;
  children: string;
}) {
  return (
    <Pressable
      role="link"
      testID={path.slice(1)}
      hitSlop={8}
      onPress={() => void openBrowserAsync(`${WEB_URL}${path}`)}
    >
      <Text className={cn('text-sm text-primary', className)}>{children}</Text>
    </Pressable>
  );
}

function NoticeAlert({ notice }: { notice: SignInNotice }) {
  if (typeof notice === 'object' && notice !== null) {
    const ended =
      notice.everywhere === 1 ? '1 session' : `${notice.everywhere} sessions`;
    return (
      <Alert variant="info" icon={InfoIcon}>
        <AlertTitle>You’ve signed out everywhere</AlertTitle>
        <AlertDescription>{`${ended} ended. Sign in again to continue.`}</AlertDescription>
      </Alert>
    );
  }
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
