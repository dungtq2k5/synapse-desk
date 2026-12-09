import {
  ApiError,
  twoFactorAuthControllerActivateV1,
  twoFactorAuthControllerGenerateV1,
  type GenerateTwoFactorResponseDto,
} from '@synapsedesk/api-client';
import * as Clipboard from 'expo-clipboard';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleAlertIcon,
  CopyIcon,
  ExternalLinkIcon,
  Share2Icon,
  TriangleAlertIcon,
} from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Image,
  type LayoutChangeEvent,
  Linking,
  Share,
  View,
} from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Icon } from '@/components/ui/icon';
import { Label } from '@/components/ui/label';
import { Text } from '@/components/ui/text';
import { deviceName } from '@/lib/session';
import { manualKey } from '@synapsedesk/client-logic';
import { AuthScreen, useReach } from './auth-screen';
import { CodeSlots } from './code-slots';

export type Enabled = { codes: string[]; signedIn: boolean };

/**
 * A new two-step secret, asked for once: a second would replace the one the
 * key and the QR code show. `failed` is the reason it couldn't be had.
 */
export function useSetupSecret() {
  const [secret, setSecret] = useState<GenerateTwoFactorResponseDto | null>(
    null,
  );
  const [failed, setFailed] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    twoFactorAuthControllerGenerateV1()
      .then((answer) => setSecret(answer.data ?? null))
      .catch((error: unknown) =>
        setFailed(error instanceof Error ? error.message : String(error)),
      );
  }, []);

  return { secret, failed };
}

/**
 * Two-step setup, for an organization that requires it (or a Super Admin, who
 * always must): add the key to an authenticator app (opened with it, typed,
 * or scanned from another device), confirm with a code, then the backup
 * codes, shown once. Both calls are allowed on the sign-in
 * challenge alone; confirming through it also signs the member in, so
 * `onEnrolled` says whether a code is still due.
 */
export function TwoStepSetup({
  superAdmin = false,
  onEnrolled,
  onBack,
}: {
  superAdmin?: boolean;
  onEnrolled: (signedIn: boolean) => void;
  onBack: () => void;
}) {
  const { secret, failed } = useSetupSecret();
  const [enabled, setEnabled] = useState<Enabled | null>(null);
  const [saved, setSaved] = useState(false);
  const { reach, onFieldLayout, onInputLayout, onButtonLayout } = useReach();

  if (failed) {
    return (
      <AuthScreen title="Set up two-step verification">
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t start setup</AlertTitle>
          <AlertDescription>{failed}</AlertDescription>
        </Alert>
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

  if (enabled) {
    return (
      <AuthScreen
        above="Step 2 of 2"
        title="Save your backup codes"
        lead="If you lose your phone, each of these codes lets you sign in once."
      >
        <Alert variant="warning" icon={TriangleAlertIcon}>
          <AlertTitle>You won’t see these codes again</AlertTitle>
          <AlertDescription>
            Copy or share them now and keep them somewhere safe.
          </AlertDescription>
        </Alert>
        <BackupCodeList
          codes={enabled.codes}
          saved={saved}
          onSavedChange={setSaved}
        />
        <Button
          testID="continue"
          disabled={!saved}
          accessibilityState={{ disabled: !saved }}
          onPress={() => onEnrolled(enabled.signedIn)}
        >
          <Text>Continue</Text>
        </Button>
      </AuthScreen>
    );
  }

  return (
    <AuthScreen
      above="Step 1 of 2"
      title="Set up two-step verification"
      reach={reach}
      lead={
        superAdmin
          ? 'Super Admins must use a second step when they sign in. Add this key to an authenticator app.'
          : 'Your organization requires a second step when you sign in. Add this key to an authenticator app.'
      }
    >
      <ScanAndConfirm
        secret={secret}
        onEnabled={setEnabled}
        onFieldLayout={onFieldLayout}
        onInputLayout={onInputLayout}
        onButtonLayout={onButtonLayout}
      />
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

/**
 * The key first, as a phone adds it: "Open in authenticator app" hands the
 * `otpauth://` link to whichever app takes it, with a line when none does;
 * then the key to type, with Copy; then the QR code, folded away, for an
 * authenticator on another device; then the code that confirms it.
 */
export function ScanAndConfirm({
  secret,
  onEnabled,
  spaced = false,
  onFieldLayout,
  onInputLayout,
  onButtonLayout,
}: {
  secret: GenerateTwoFactorResponseDto | null;
  onEnabled: (enabled: Enabled) => void;
  /** The code's slots apart, as signed-in setup draws them. */
  spaced?: boolean;
  onFieldLayout?: (event: LayoutChangeEvent) => void;
  onInputLayout?: (event: LayoutChangeEvent) => void;
  onButtonLayout?: (event: LayoutChangeEvent) => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [noApp, setNoApp] = useState(false);
  const [qr, setQr] = useState(false);
  const key = secret ? manualKey(secret.otpauthUri) : '';

  const openApp = async () => {
    if (!secret) return;
    setNoApp(false);
    try {
      await Linking.openURL(secret.otpauthUri);
    } catch {
      // No app on the phone takes the otpauth scheme.
      setNoApp(true);
    }
  };

  const submit = async () => {
    if (code.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await twoFactorAuthControllerActivateV1({
        code,
        deviceName: deviceName(),
      });
      onEnabled({
        codes: answer.data?.backupCodes ?? [],
        signedIn: answer.data?.user != null,
      });
    } catch (failure) {
      setBusy(false);
      setError(
        failure instanceof ApiError && failure.status < 500
          ? 'That code didn’t match. Check the time on your phone is set automatically, then try the current code.'
          : failure instanceof Error
            ? failure.message
            : 'Something went wrong.',
      );
      setCode('');
    }
  };

  const copyKey = async () => {
    await Clipboard.setStringAsync(key.replaceAll(' ', ''));
    setCopied(true);
    AccessibilityInfo.announceForAccessibility('Key copied');
  };

  return (
    <>
      <View className="gap-2">
        <Button
          testID="open-authenticator"
          variant="outline"
          disabled={!secret}
          onPress={() => void openApp()}
        >
          <Icon as={ExternalLinkIcon} className="size-4" />
          <Text>Open in authenticator app</Text>
        </Button>
        {noApp && (
          <Text role="alert" className="text-sm text-destructive">
            No app on this phone opened the key. Copy it into your authenticator
            app instead.
          </Text>
        )}
      </View>

      <View className="gap-2">
        <Text className="text-sm text-muted-foreground">
          Or enter this key in your app:
        </Text>
        <View className="flex-row items-center gap-2 rounded-md bg-muted py-1 pl-3 pr-1">
          <Text
            selectable
            testID="setup-key"
            className="flex-1 font-mono text-sm"
          >
            {key}
          </Text>
          <Button
            variant="ghost"
            size="icon"
            accessibilityLabel={copied ? 'Key copied' : 'Copy key'}
            disabled={!secret}
            onPress={() => void copyKey()}
          >
            <Icon as={copied ? CheckIcon : CopyIcon} className="size-4" />
          </Button>
        </View>
      </View>

      <View className="gap-3">
        <Button
          testID="toggle-qr"
          variant="ghost"
          size="sm"
          className="self-start px-0"
          accessibilityState={{ expanded: qr }}
          disabled={!secret}
          onPress={() => setQr((shown) => !shown)}
        >
          <Icon as={qr ? ChevronUpIcon : ChevronDownIcon} className="size-4" />
          <Text>{qr ? 'Hide QR code' : 'Show QR code'}</Text>
        </Button>
        {qr && secret && (
          // Black on white in both themes, as the gateway draws it, so a phone can scan it.
          <Image
            source={{ uri: secret.qrCodeDataUrl }}
            accessibilityLabel="QR code for setting up two-step verification"
            className="size-44 rounded-md"
          />
        )}
      </View>

      <View className="gap-5">
        <View className="gap-2" onLayout={onFieldLayout}>
          <Label>Enter the 6-digit code from the app</Label>
          <CodeSlots
            onLayout={onInputLayout}
            label="Enter the 6-digit code from the app"
            value={code}
            onChange={setCode}
            invalid={Boolean(error)}
            autoFocus={false}
            spaced={spaced}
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
        <Button
          testID="verify-setup"
          onLayout={onButtonLayout}
          disabled={busy || !secret}
          accessibilityState={{ busy, disabled: busy || !secret }}
          onPress={() => void submit()}
        >
          <Text>Verify and continue</Text>
        </Button>
      </View>
    </>
  );
}

/**
 * Backup codes, shown once: the list, copy, the system share sheet (where a
 * phone saves a file), and the box that says they're saved.
 */
export function BackupCodeList({
  codes,
  saved,
  onSavedChange,
  label = 'I’ve saved my backup codes somewhere safe',
}: {
  codes: string[];
  saved: boolean;
  onSavedChange: (saved: boolean) => void;
  /** The box's words: regenerated codes say "new". */
  label?: string;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await Clipboard.setStringAsync(codes.join('\n'));
    setCopied(true);
    AccessibilityInfo.announceForAccessibility('Backup codes copied');
  };

  return (
    <>
      <View className="flex-row flex-wrap gap-y-2 rounded-md bg-muted p-4">
        {codes.map((code) => (
          <Text key={code} className="w-1/2 font-mono text-sm">
            {code}
          </Text>
        ))}
      </View>

      <View className="flex-row gap-2">
        <Button variant="outline" onPress={() => void copy()}>
          <Icon as={copied ? CheckIcon : CopyIcon} className="size-4" />
          <Text>{copied ? 'Copied' : 'Copy codes'}</Text>
        </Button>
        <Button
          variant="outline"
          onPress={() =>
            void Share.share({
              title: 'SynapseDesk backup codes',
              message: `${codes.join('\n')}\n`,
            })
          }
        >
          <Icon as={Share2Icon} className="size-4" />
          <Text>Share</Text>
        </Button>
      </View>

      <View className="flex-row items-center gap-2">
        <Checkbox
          testID="codes-saved"
          accessibilityLabel={label}
          checked={saved}
          onCheckedChange={onSavedChange}
        />
        <Label onPress={() => onSavedChange(!saved)}>{label}</Label>
      </View>
    </>
  );
}
