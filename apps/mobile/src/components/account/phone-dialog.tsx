import {
  otpControllerRequestPhoneVerificationV1,
  otpControllerVerifyPhoneV1,
} from '@synapsedesk/api-client';
import {
  countdown,
  maskedLabel,
  minutesFrom,
  wrongCode,
  type CodeProblem,
  phoneNumberFrom,
} from '@synapsedesk/client-logic';
import {
  CircleAlertIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react-native';
import { useCallback, useEffect, useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { CodeSlots } from '@/components/auth/code-slots';
import { Field } from '@/components/auth/field';
import { RetryAlert } from '@/components/auth/retry-alert';
import {
  Alert,
  AlertDescription,
  AlertText,
  AlertTitle,
} from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { useCodeChallenge } from './use-code-challenge';

/**
 * Add or change the phone number, as the web's dialog: the number, then the
 * texted code. The current number stays until a new one is verified. A number
 * the first code couldn't be sent to comes back as typed, with why under it.
 */
export function PhoneDialog({
  open,
  onClose,
  current,
  onVerified,
}: {
  open: boolean;
  onClose: () => void;
  /** The verified number now, when changing it. */
  current: string | null;
  onVerified: () => void;
}) {
  const [number, setNumber] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [refused, setRefused] = useState<string | null>(null);
  const startOver = () => {
    setNumber(null);
    setTyped('');
    setRefused(null);
  };
  const close = () => {
    startOver();
    onClose();
  };
  return (
    <Dialog
      title={
        number
          ? 'Enter the code'
          : current
            ? 'Change phone number'
            : 'Add a phone number'
      }
      open={open}
      onClose={close}
      dismissable={false}
    >
      {number ? (
        <CodeStep
          number={number}
          onChangeNumber={startOver}
          onVerified={() => {
            startOver();
            onVerified();
          }}
          onRefused={(reason) => {
            setRefused(reason);
            setNumber(null);
          }}
        />
      ) : (
        <NumberStep
          // A new one once closed: Cancel leaves it in place, still filled in.
          key={typed}
          current={current}
          typed={typed}
          refused={refused}
          onSend={(next, value) => {
            setTyped(value);
            setNumber(next);
          }}
          onCancel={close}
        />
      )}
    </Dialog>
  );
}

function NumberStep({
  current,
  typed,
  refused,
  onSend,
  onCancel,
}: {
  current: string | null;
  /** What the field starts with: a number the server refused, as it was typed. */
  typed: string;
  /** Why the server refused it. */
  refused: string | null;
  onSend: (number: string, typed: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(typed);
  const [error, setError] = useState(refused);

  const submit = () => {
    const number = phoneNumberFrom(value);
    if (!number) {
      setError('Enter the number with its country code, like +1.');
      return;
    }
    onSend(number, value);
  };

  return (
    <View className="gap-4">
      <Text className="text-sm text-muted-foreground">
        {current
          ? 'Your current number stays until the new one is verified.'
          : 'We’ll text a code to confirm it.'}
      </Text>
      {current && (
        <Text className="text-sm">
          <Text className="text-sm text-muted-foreground">Current: </Text>
          {current}
        </Text>
      )}
      <Field
        announce
        label={current ? 'New phone number' : 'Phone number'}
        description="Include the country code."
        error={error}
      >
        <Input
          testID="phone-number"
          accessibilityLabel={current ? 'New phone number' : 'Phone number'}
          // Read with the field: a refused number comes back focused, which cuts
          // off anything said just before.
          accessibilityHint={error ?? undefined}
          inputMode="tel"
          autoComplete="tel"
          placeholder="+1 555 010 0199"
          autoFocus
          invalid={Boolean(error)}
          value={value}
          onChangeText={setValue}
          onSubmitEditing={submit}
        />
      </Field>
      <View className="gap-2">
        <Button testID="send-code" onPress={submit}>
          <Text>Send code</Text>
        </Button>
        <Button variant="outline" onPress={onCancel}>
          <Text>Cancel</Text>
        </Button>
      </View>
    </View>
  );
}

function problemText(problem: CodeProblem | null): string | null {
  switch (problem?.kind) {
    case 'wrong':
      return wrongCode(problem.attemptsRemaining);
    case 'out-of-attempts':
      return 'Too many incorrect attempts. Request a new code.';
    case 'expired':
      return 'That code has expired. Send yourself a new one.';
    default:
      return null;
  }
}

/**
 * The texted code, as the web's code entry: where it went, the slots, what
 * went wrong, Verify or "Request a new code", the resend line with its wait,
 * and Change number.
 */
function CodeStep({
  number,
  onChangeNumber,
  onVerified,
  onRefused,
}: {
  number: string;
  onChangeNumber: () => void;
  onVerified: () => void;
  /** The first code couldn't be sent, and why. */
  onRefused: (reason: string) => void;
}) {
  const request = useCallback(
    async () =>
      (await otpControllerRequestPhoneVerificationV1({ phoneNumber: number }))
        .data,
    [number],
  );
  const state = useCodeChallenge({
    status: null,
    request,
    verify: async (code) => (await otpControllerVerifyPhoneV1({ code })).data,
    onVerified: () => {
      AccessibilityInfo.announceForAccessibility('Phone number verified');
      onVerified();
    },
  });
  const { challenge, problem, spent, limited } = state;
  const busy = state.phase === 'verifying' || state.phase === 'sending';
  const message = problemText(problem);
  const refused =
    !challenge && problem?.kind === 'failed' ? problem.message : null;
  useEffect(() => {
    if (refused) onRefused(refused);
  }, [refused, onRefused]);

  return (
    <View className="gap-4">
      <Text className="text-sm text-muted-foreground">
        {challenge ? (
          <>
            We sent a code to{' '}
            <Text
              className="text-sm text-muted-foreground"
              accessibilityLabel={maskedLabel(challenge.target)}
            >
              {challenge.target}
            </Text>
            . It expires in {challenge.expiresInMinutes} minutes.
          </>
        ) : state.phase === 'ready' ? (
          // Too many requests: nothing is on its way, and the alert says so.
          number
        ) : (
          'Sending…'
        )}
      </Text>
      {limited && (
        <Alert announce variant="warning" icon={TriangleAlertIcon}>
          <AlertTitle>Too many code requests</AlertTitle>
          <AlertDescription>
            {`You can request another code in ${minutesFrom(limited.seconds)} minutes. The last code we sent still works.`}
          </AlertDescription>
        </Alert>
      )}
      {problem?.kind === 'paused' && (
        <RetryAlert
          title="Too many attempts"
          what="verification is paused"
          seconds={problem.seconds}
        />
      )}
      {/* Not the first code's refusal: the number's own field says that one. */}
      {challenge && problem?.kind === 'failed' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Something went wrong</AlertTitle>
          <AlertDescription>{problem.message}</AlertDescription>
        </Alert>
      )}
      <View className="gap-2">
        <CodeSlots
          testID="phone-code"
          value={state.code}
          onChange={state.setCode}
          onComplete={(value) => void state.check(value)}
          length={challenge?.codeLength}
          invalid={Boolean(message)}
          autoFocus={Boolean(challenge) && !spent}
        />
        {message && <AlertText>{message}</AlertText>}
      </View>
      {spent ? (
        <Button disabled={busy} onPress={() => void state.send()}>
          <Icon as={RefreshCwIcon} className="size-4 text-primary-foreground" />
          <Text>Request a new code</Text>
        </Button>
      ) : (
        <Button
          testID="verify-phone"
          disabled={
            busy || !challenge || state.code.length !== challenge.codeLength
          }
          accessibilityState={{ busy: state.phase === 'verifying' }}
          onPress={() => void state.check(state.code)}
        >
          <Text>{state.phase === 'verifying' ? 'Verifying…' : 'Verify'}</Text>
        </Button>
      )}
      {!spent && (
        <Text className="text-sm text-muted-foreground">
          Didn’t get it?{' '}
          {state.resendIn > 0 ? (
            `Resend code in ${countdown(state.resendIn)}`
          ) : (
            <Text
              role="button"
              className="text-sm font-medium text-primary"
              onPress={busy ? undefined : () => void state.send()}
            >
              Resend code
            </Text>
          )}
        </Text>
      )}
      <Button
        variant="link"
        className="h-auto self-start px-0"
        onPress={onChangeNumber}
      >
        <Text>Change number</Text>
      </Button>
    </View>
  );
}
