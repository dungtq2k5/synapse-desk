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
} from '@synapsedesk/client-logic';
import {
  CircleAlertIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react-native';
import { useCallback, useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { CodeSlots } from '@/components/auth/code-slots';
import { Field } from '@/components/auth/field';
import { RetryAlert } from '@/components/auth/retry-alert';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { useCodeChallenge } from './use-code-challenge';

/** A number with its country code: `+`, then 7 to 15 digits. */
const PHONE = /^\+[1-9]\d{6,14}$/;

/**
 * Add or change the phone number, as the web's dialog: the number, then the
 * texted code. The current number stays until a new one is verified.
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
  const close = () => {
    setNumber(null);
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
          onChangeNumber={() => setNumber(null)}
          onVerified={() => {
            setNumber(null);
            onVerified();
          }}
        />
      ) : (
        <NumberStep current={current} onSend={setNumber} onCancel={close} />
      )}
    </Dialog>
  );
}

function NumberStep({
  current,
  onSend,
  onCancel,
}: {
  current: string | null;
  onSend: (number: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    const number = value.replaceAll(/[\s()-]/g, '');
    if (!PHONE.test(number)) {
      setError('Enter the number with its country code, like +1.');
      return;
    }
    onSend(number);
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
}: {
  number: string;
  onChangeNumber: () => void;
  onVerified: () => void;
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
          // Refused: nothing is on its way, and the alert below says why.
          number
        ) : (
          'Sending…'
        )}
      </Text>
      {limited && (
        <Alert variant="warning" icon={TriangleAlertIcon}>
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
      {problem?.kind === 'failed' && (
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
        {message && (
          <Text role="alert" className="text-sm text-destructive">
            {message}
          </Text>
        )}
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
