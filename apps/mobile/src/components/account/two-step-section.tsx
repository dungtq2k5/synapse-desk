import {
  ApiError,
  getSessionsControllerListV1QueryKey,
  getTwoFactorAuthControllerGetBackupCodesStatusV1QueryKey,
  twoFactorAuthControllerDisableV1,
  twoFactorAuthControllerRegenerateBackupCodesV1,
  useTwoFactorAuthControllerGetBackupCodesStatusV1,
} from '@synapsedesk/api-client';
import { TOTP_CODE_LENGTH } from '@synapsedesk/contracts';
import { dayDate } from '@synapsedesk/client-logic';
import { useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import {
  CircleAlertIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
} from 'lucide-react-native';
import { useState, type ReactNode } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { CodeSlots } from '@/components/auth/code-slots';
import { Field } from '@/components/auth/field';
import { PasswordInput } from '@/components/auth/password-input';
import { RetryAlert } from '@/components/auth/retry-alert';
import { BackupCodeList } from '@/components/auth/two-step-setup';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Label } from '@/components/ui/label';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { failureOf, type Failure } from './password-section';
import { SectionCard } from './section-card';

/**
 * Two-step verification, as the web's section: on, with its backup codes
 * (regenerate) and a way to turn it off unless the organization requires
 * it; or off, with Turn on, which opens its own screen. Each change takes the
 * password, so an account without one (Google only) is pointed at setting
 * one (`onSetPassword`).
 */
export function TwoStepSection({
  enabled,
  required,
  organizationName,
  hasPassword,
  onSetPassword,
}: {
  enabled: boolean;
  required: boolean;
  organizationName: string;
  hasPassword: boolean;
  onSetPassword: () => void;
}) {
  const queryClient = useQueryClient();
  const auth = useAuth();
  const changed = () => {
    void auth.refresh().catch((error: unknown) => {
      console.warn('Reading the account again failed', error);
    });
    void queryClient.invalidateQueries({
      queryKey: getTwoFactorAuthControllerGetBackupCodesStatusV1QueryKey(),
    });
    void queryClient.invalidateQueries({
      queryKey: getSessionsControllerListV1QueryKey(),
    });
  };

  if (!enabled) {
    return (
      <SectionCard
        title="Two-step verification"
        badge={
          <Badge variant="secondary">
            <Text>Off</Text>
          </Badge>
        }
        lead="Add a second step when you sign in, so a stolen password isn’t enough."
      >
        <Button
          testID="turn-on-two-step"
          className="self-start"
          onPress={() => router.push('/two-step-on')}
        >
          <Icon as={ShieldCheckIcon} className="size-4" />
          <Text>Turn on</Text>
        </Button>
      </SectionCard>
    );
  }

  return (
    <SectionCard
      title="Two-step verification"
      badge={
        <Badge
          className="border-success-border bg-success-subtle"
          textClassName="text-success-subtle-foreground"
        >
          <Icon
            as={ShieldCheckIcon}
            className="size-3 text-success-subtle-foreground"
          />
          <Text>On</Text>
        </Badge>
      }
    >
      <BackupCodesRow canRegenerate={hasPassword} onRegenerated={changed} />
      <View className="h-px bg-border" />
      {hasPassword ? (
        <TurnOffRow
          required={required}
          organizationName={organizationName}
          onDisabled={changed}
        />
      ) : (
        <Text className="text-sm text-muted-foreground">
          <Text
            role="link"
            className="text-sm font-medium text-primary"
            onPress={onSetPassword}
          >
            Set a password
          </Text>{' '}
          to change two-step settings.
        </Text>
      )}
    </SectionCard>
  );
}

function Row({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children: ReactNode;
}) {
  return (
    <View className="gap-3">
      <View className="gap-1">
        <Text className="text-sm font-medium">{title}</Text>
        <Text className="text-sm text-muted-foreground">{detail}</Text>
      </View>
      {children}
    </View>
  );
}

/** The codes left; regenerating them takes a password the account may not have. */
function BackupCodesRow({
  canRegenerate,
  onRegenerated,
}: {
  canRegenerate: boolean;
  onRegenerated: () => void;
}) {
  const status = useTwoFactorAuthControllerGetBackupCodesStatusV1();
  const [confirming, setConfirming] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const counts = status.data?.data;

  return (
    <Row
      title="Backup codes"
      detail={
        counts
          ? `${counts.remaining} of ${counts.remaining + counts.used} left${
              counts.expiresAt
                ? ` · They expire on ${dayDate(counts.expiresAt)}.`
                : '.'
            }`
          : '…'
      }
    >
      {canRegenerate && (
        <Button
          testID="regenerate-codes"
          variant="outline"
          className="self-start"
          onPress={() => setConfirming(true)}
        >
          <Icon as={RefreshCwIcon} className="size-4" />
          <Text>Regenerate codes</Text>
        </Button>
      )}
      <RegenerateDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onRegenerated={(fresh) => {
          setConfirming(false);
          setCodes(fresh);
          onRegenerated();
        }}
      />
      <NewCodesDialog codes={codes} onDone={() => setCodes(null)} />
    </Row>
  );
}

/** Asks for the password before the current codes stop working. */
function RegenerateDialog({
  open,
  onClose,
  onRegenerated,
}: {
  open: boolean;
  onClose: () => void;
  onRegenerated: (codes: string[]) => void;
}) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);

  const close = () => {
    setPassword('');
    setError(null);
    setRefusal(null);
    onClose();
  };

  const submit = async () => {
    if (!password) return setError('Enter your password.');
    setBusy(true);
    setError(null);
    setRefusal(null);
    try {
      const answer = await twoFactorAuthControllerRegenerateBackupCodesV1({
        password,
      });
      setPassword('');
      onRegenerated(answer.data?.backupCodes ?? []);
    } catch (failed) {
      if (failed instanceof ApiError && failed.status === 403) {
        setError('That’s not your current password.');
      } else {
        setRefusal(failureOf(failed));
      }
    }
    setBusy(false);
  };

  return (
    <Dialog
      title="Regenerate backup codes?"
      description="Your current codes stop working right away. Enter your password to continue."
      open={open}
      onClose={close}
    >
      <RefusalAlert refusal={refusal} onOver={() => setRefusal(null)} />
      <Field announce label="Password" error={error}>
        <PasswordInput
          testID="regenerate-password"
          accessibilityLabel="Password"
          autoComplete="current-password"
          autoFocus
          invalid={Boolean(error)}
          value={password}
          onChangeText={setPassword}
          onSubmitEditing={() => void submit()}
        />
      </Field>
      <View className="gap-2">
        <Button
          testID="confirm-regenerate"
          variant="destructive"
          disabled={busy}
          accessibilityState={{ busy, disabled: busy }}
          onPress={() => void submit()}
        >
          <Icon as={RefreshCwIcon} className="size-4" />
          <Text>Regenerate codes</Text>
        </Button>
        <Button variant="outline" onPress={close}>
          <Text>Cancel</Text>
        </Button>
      </View>
    </Dialog>
  );
}

/**
 * The new codes, shown once. Nothing dismisses it until the codes are saved:
 * not Back, not a tap outside, and Done waits for the box.
 */
function NewCodesDialog({
  codes,
  onDone,
}: {
  codes: string[] | null;
  onDone: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const done = () => {
    if (!saved) return;
    setSaved(false);
    onDone();
  };

  return (
    <Dialog
      title="Your new backup codes"
      description="Each code works once. This is the only time you’ll see them."
      open={codes !== null}
      onClose={done}
      dismissable={false}
    >
      <BackupCodeList
        codes={codes ?? []}
        saved={saved}
        onSavedChange={setSaved}
        label="I’ve saved my new backup codes"
      />
      <Button
        testID="codes-done"
        disabled={!saved}
        accessibilityState={{ disabled: !saved }}
        onPress={done}
      >
        <Text>Done</Text>
      </Button>
    </Dialog>
  );
}

function TurnOffRow({
  required,
  organizationName,
  onDisabled,
}: {
  required: boolean;
  organizationName: string;
  onDisabled: () => void;
}) {
  const [open, setOpen] = useState(false);
  const detail = required
    ? `${organizationName} requires two-step verification, so you can’t turn it off.`
    : 'You’ll need your password and a code from your app.';

  return (
    <Row title="Turn off two-step verification" detail={detail}>
      <Button
        testID="turn-off-two-step"
        variant="destructive-outline"
        className="self-start"
        disabled={required}
        accessibilityHint={required ? detail : undefined}
        accessibilityState={{ disabled: required }}
        onPress={() => setOpen(true)}
      >
        <Icon as={ShieldOffIcon} className="size-4 text-destructive" />
        <Text>Turn off</Text>
      </Button>
      <TurnOffDialog
        open={open}
        onClose={() => setOpen(false)}
        organizationName={organizationName}
        onDisabled={() => {
          setOpen(false);
          AccessibilityInfo.announceForAccessibility(
            'Two-step verification is off',
          );
          onDisabled();
        }}
      />
    </Row>
  );
}

/**
 * Turning two-step off takes the password and a code from the app. An
 * organization that requires two-step refuses (a 400), and the dialog then
 * only closes.
 */
function TurnOffDialog({
  open,
  onClose,
  organizationName,
  onDisabled,
}: {
  open: boolean;
  onClose: () => void;
  organizationName: string;
  onDisabled: () => void;
}) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<{ password?: string; code?: string }>({});
  const [refusal, setRefusal] = useState<Failure | 'required' | null>(null);
  const [busy, setBusy] = useState(false);

  const close = () => {
    setPassword('');
    setCode('');
    setError({});
    setRefusal(null);
    onClose();
  };

  const submit = async () => {
    const found = {
      password: password ? undefined : 'Enter your password.',
      code:
        code.length === TOTP_CODE_LENGTH
          ? undefined
          : `Enter the ${TOTP_CODE_LENGTH}-digit code.`,
    };
    setError(found);
    if (found.password || found.code) return;

    setBusy(true);
    setRefusal(null);
    try {
      await twoFactorAuthControllerDisableV1({ password, code });
      setBusy(false);
      close();
      onDisabled();
      return;
    } catch (failed) {
      if (failed instanceof ApiError && failed.status === 403) {
        // The server doesn't say which of the two was wrong.
        setError({ code: 'Check your password and the code, then try again.' });
        setCode('');
      } else if (failed instanceof ApiError && failed.status === 400) {
        setRefusal('required');
      } else {
        setRefusal(failureOf(failed));
      }
    }
    setBusy(false);
  };

  const blocked = refusal === 'required';
  return (
    <Dialog
      title="Turn off two-step verification?"
      description="Signing in will need only your password. Enter your password and a code from your app to confirm."
      open={open}
      onClose={close}
    >
      {blocked ? (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>{`${organizationName} requires two-step verification`}</AlertTitle>
          <AlertDescription>
            You can’t turn it off while your organization requires it.
          </AlertDescription>
        </Alert>
      ) : (
        <RefusalAlert refusal={refusal} onOver={() => setRefusal(null)} />
      )}
      <Field announce label="Password" error={error.password}>
        <PasswordInput
          testID="turn-off-password"
          accessibilityLabel="Password"
          autoComplete="current-password"
          autoFocus
          editable={!blocked}
          invalid={Boolean(error.password)}
          value={password}
          onChangeText={setPassword}
        />
      </Field>
      <View className="gap-2">
        <Label>Code from your app</Label>
        <CodeSlots
          testID="turn-off-code"
          label="Code from your app"
          value={code}
          onChange={setCode}
          invalid={Boolean(error.code)}
          autoFocus={false}
        />
        {error.code && (
          <Text role="alert" className="text-sm text-destructive">
            {error.code}
          </Text>
        )}
      </View>
      <View className="gap-2">
        {blocked ? (
          <Button variant="outline" onPress={close}>
            <Text>Close</Text>
          </Button>
        ) : (
          <>
            <Button
              testID="confirm-turn-off"
              variant="destructive"
              disabled={busy}
              accessibilityState={{ busy, disabled: busy }}
              onPress={() => void submit()}
            >
              <Icon as={ShieldOffIcon} className="size-4" />
              <Text>Turn off</Text>
            </Button>
            <Button variant="outline" onPress={close}>
              <Text>Cancel</Text>
            </Button>
          </>
        )}
      </View>
    </Dialog>
  );
}

/** A dialog's refusal: a 429 counting down, or the server's message. */
function RefusalAlert({
  refusal,
  onOver,
}: {
  refusal: Failure | null;
  onOver: () => void;
}) {
  if (refusal?.kind === 'throttled') {
    return (
      <RetryAlert
        title="Too many attempts"
        what="this is paused"
        seconds={refusal.seconds}
        onOver={onOver}
      />
    );
  }
  if (refusal?.kind === 'other') {
    return (
      <Alert variant="destructive" icon={CircleAlertIcon}>
        <AlertTitle>Something went wrong</AlertTitle>
        <AlertDescription>{refusal.message}</AlertDescription>
      </Alert>
    );
  }
  return null;
}
