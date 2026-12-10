import {
  ApiError,
  authControllerChangePasswordV1,
  authControllerForgotPasswordV1,
  getSessionsControllerListV1QueryKey,
} from '@synapsedesk/api-client';
import {
  maskedLabel,
  maskEmail,
  passwordNeeds,
} from '@synapsedesk/client-logic';
import { useQueryClient } from '@tanstack/react-query';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  KeyRoundIcon,
} from 'lucide-react-native';
import { useState, type ComponentRef, type Ref } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { Field } from '@/components/auth/field';
import { PasswordChecklist } from '@/components/auth/password-checklist';
import { PasswordInput } from '@/components/auth/password-input';
import { RetryAlert } from '@/components/auth/retry-alert';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button, type ButtonProps } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { SectionCard } from './section-card';

export type Failure =
  | { kind: 'throttled'; seconds: number | null }
  | { kind: 'other'; message: string };

/** A refusal as a section's alert shows it: a 429's wait, or the message. */
export const failureOf = (failed: unknown): Failure =>
  failed instanceof ApiError && failed.status === 429
    ? { kind: 'throttled', seconds: failed.retryAfterSeconds }
    : {
        kind: 'other',
        message:
          failed instanceof Error ? failed.message : 'Something went wrong.',
      };

/** "You were signed out on 2 other devices.", as a changed password says. */
export function signedOutElsewhere(count: number): string {
  if (count === 0) return 'No other devices were signed in.';
  return `You were signed out on ${count === 1 ? '1 other device' : `${count} other devices`}.`;
}

/**
 * The password, as the web's section: change it, or, for someone who has
 * only signed in with Google, set one through the emailed reset link.
 * `setPasswordRef` is the Set a password button, which two-step points at.
 */
export function PasswordSection({
  email,
  hasPassword,
  setPasswordRef,
}: {
  email: string;
  hasPassword: boolean;
  setPasswordRef?: Ref<ComponentRef<typeof View>>;
}) {
  return hasPassword ? (
    <SectionCard
      title="Password"
      lead="Changing it signs you out everywhere else."
    >
      <ChangePassword />
    </SectionCard>
  ) : (
    <SectionCard title="Password">
      <SetPassword email={email} buttonRef={setPasswordRef} />
    </SectionCard>
  );
}

type Errors = { current?: string; next?: string; confirm?: string };

function ChangePassword() {
  const queryClient = useQueryClient();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState<number | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);

  const submit = async () => {
    const found: Errors = {
      current: current ? undefined : 'Enter your current password.',
      next: passwordNeeds(next) ?? undefined,
      confirm: next === confirm ? undefined : 'The passwords don’t match.',
    };
    setErrors(found);
    if (found.current || found.next || found.confirm) return;

    setBusy(true);
    setFailure(null);
    setChanged(null);
    try {
      const answer = await authControllerChangePasswordV1({
        currentPassword: current,
        newPassword: next,
      });
      const count = answer.data?.revokedSessionCount ?? 0;
      setChanged(count);
      setCurrent('');
      setNext('');
      setConfirm('');
      AccessibilityInfo.announceForAccessibility(
        `Password changed. ${signedOutElsewhere(count)}`,
      );
      void queryClient.invalidateQueries({
        queryKey: getSessionsControllerListV1QueryKey(),
      });
    } catch (failed) {
      if (failed instanceof ApiError && failed.status === 403) {
        setErrors({ current: 'That’s not your current password.' });
      } else if (failed instanceof ApiError && failed.status === 400) {
        setErrors({ next: failed.message });
      } else {
        setFailure(failureOf(failed));
      }
    }
    setBusy(false);
  };

  return (
    <View className="gap-5">
      {changed !== null && (
        <Alert variant="success" icon={CircleCheckIcon}>
          <AlertTitle>Password changed</AlertTitle>
          <AlertDescription>{signedOutElsewhere(changed)}</AlertDescription>
        </Alert>
      )}
      {failure?.kind === 'throttled' && (
        <RetryAlert
          title="Too many attempts"
          what="changing your password is paused"
          seconds={failure.seconds}
          onOver={() => setFailure(null)}
        />
      )}
      {failure?.kind === 'other' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t change your password</AlertTitle>
          <AlertDescription>{failure.message}</AlertDescription>
        </Alert>
      )}
      <Field announce label="Current password" error={errors.current}>
        <PasswordInput
          testID="current-password"
          accessibilityLabel="Current password"
          autoComplete="current-password"
          invalid={Boolean(errors.current)}
          value={current}
          onChangeText={setCurrent}
        />
      </Field>
      <View className="gap-2">
        <Field announce label="New password" error={errors.next}>
          <PasswordInput
            testID="new-password"
            accessibilityLabel="New password"
            autoComplete="new-password"
            invalid={Boolean(errors.next)}
            value={next}
            onChangeText={setNext}
          />
        </Field>
        <PasswordChecklist value={next} />
      </View>
      <Field announce label="Confirm new password" error={errors.confirm}>
        <PasswordInput
          testID="confirm-password"
          accessibilityLabel="Confirm new password"
          autoComplete="new-password"
          invalid={Boolean(errors.confirm)}
          value={confirm}
          onChangeText={setConfirm}
        />
      </Field>
      <Button
        testID="change-password"
        className="self-start"
        disabled={busy}
        accessibilityState={{ busy, disabled: busy }}
        onPress={() => void submit()}
      >
        <Text>{busy ? 'Changing password…' : 'Change password'}</Text>
      </Button>
    </View>
  );
}

function SetPassword({
  email,
  buttonRef,
}: {
  email: string;
  buttonRef?: Ref<ComponentRef<typeof View>>;
}) {
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const masked = maskEmail(email);

  const send = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await authControllerForgotPasswordV1({ email });
      setSent(true);
    } catch (failed) {
      setFailure(failureOf(failed));
    }
    setBusy(false);
  };

  if (sent) {
    return (
      <Alert variant="success" icon={CircleCheckIcon}>
        <AlertTitle>Check your email</AlertTitle>
        <AlertDescription>
          We sent a link to{' '}
          <Text accessibilityLabel={maskedLabel(masked)}>{masked}</Text>. Open
          it to set your password.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <View className="gap-5">
      <Alert variant="info" icon={InfoIcon}>
        <AlertTitle>You sign in with Google</AlertTitle>
        <AlertDescription>
          Your account doesn’t have a password yet. Set one to sign in with your
          email and password too.
        </AlertDescription>
      </Alert>
      {failure?.kind === 'throttled' && (
        <RetryAlert
          title="Too many requests"
          what="sending is paused"
          seconds={failure.seconds}
          onOver={() => setFailure(null)}
        />
      )}
      {failure?.kind === 'other' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t send the link</AlertTitle>
          <AlertDescription>{failure.message}</AlertDescription>
        </Alert>
      )}
      <Button
        // Button types its ref as Pressable's component, not the view it renders.
        ref={buttonRef as ButtonProps['ref']}
        testID="set-password"
        variant="outline"
        className="self-start"
        disabled={busy}
        accessibilityState={{ busy, disabled: busy }}
        onPress={() => void send()}
      >
        <Icon as={KeyRoundIcon} className="size-4" />
        <Text>{busy ? 'Sending link…' : 'Set a password'}</Text>
      </Button>
    </View>
  );
}
