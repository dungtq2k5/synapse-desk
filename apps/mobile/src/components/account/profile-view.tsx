import {
  UpdateOwnProfileDtoGender,
  usersControllerUpdateOwnProfileV1,
  type UserResponseDto,
} from '@synapsedesk/api-client';
import { isoDate, typedDate, usDate } from '@synapsedesk/client-logic';
import { usePreventRemove } from 'expo-router';
import {
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  LockIcon,
  PlusIcon,
  TriangleAlertIcon,
} from 'lucide-react-native';
import { useState } from 'react';
import { AccessibilityInfo, Pressable, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { Field } from '@/components/auth/field';
import { PageTitle } from '@/components/shell/page-title';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetOption } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { PhoneDialog } from './phone-dialog';
import { ProfilePhoto } from './profile-photo';

const GENDERS = [
  [UpdateOwnProfileDtoGender.FEMALE, 'Female'],
  [UpdateOwnProfileDtoGender.MALE, 'Male'],
  [UpdateOwnProfileDtoGender.OTHER, 'Other'],
  [UpdateOwnProfileDtoGender.UNSPECIFIED, 'Prefer not to say'],
] as const;

type Gender = (typeof GENDERS)[number][0];

/** A gender this form offers, or '' for none (an unknown one included). */
const genderOf = (value: string | null | undefined): Gender | '' =>
  GENDERS.find(([gender]) => gender === value)?.[0] ?? '';

type Draft = { fullName: string; dob: string; gender: Gender | '' };

const draftOf = (user: UserResponseDto): Draft => ({
  fullName: user.fullName,
  dob: user.dob ? usDate(user.dob) : '',
  gender: genderOf(user.gender),
});

/** The profile form, once the signed-in person is known. */
export function ProfileView() {
  const auth = useAuth();
  if (auth.state.status !== 'signed-in') return null;
  return <ProfileForm user={auth.state.me.user} />;
}

/**
 * How you appear to your team, as the web's profile: the photo, your name,
 * the email (fixed), the phone number (through its own dialog), date of birth
 * and gender. Saving says where it is (Unsaved changes, Saving…, Saved), and
 * leaving with unsaved changes, by the back button or the gesture, asks first.
 */
export function ProfileForm({ user }: { user: UserResponseDto }) {
  const auth = useAuth();
  const [saved, setSaved] = useState<Draft>(() => draftOf(user));
  const [draft, setDraft] = useState<Draft>(saved);
  const [errors, setErrors] = useState<{ fullName?: string; dob?: string }>({});
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [failed, setFailed] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [genderOpen, setGenderOpen] = useState(false);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);

  const dirty =
    draft.fullName !== saved.fullName ||
    draft.dob !== saved.dob ||
    draft.gender !== saved.gender;
  usePreventRemove(dirty, ({ repeat }) => setLeaving(() => repeat));

  const edit = (change: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...change }));
    setStatus('idle');
  };

  const submit = async () => {
    if (!dirty) return;
    const dob = draft.dob.trim() ? isoDate(draft.dob) : null;
    const found = {
      fullName:
        draft.fullName.trim().length >= 2
          ? undefined
          : 'Enter your full name (at least 2 characters).',
      dob:
        draft.dob.trim() && !dob ? 'Enter a date like 03/14/1990.' : undefined,
    };
    setErrors(found);
    if (found.fullName || found.dob) return;

    setStatus('saving');
    setFailed(false);
    try {
      const answer = await usersControllerUpdateOwnProfileV1({
        fullName: draft.fullName.trim(),
        dob,
        gender: draft.gender || null,
      });
      const next = answer.data ? draftOf(answer.data) : draft;
      setSaved(next);
      setDraft(next);
      setStatus('saved');
      if (answer.data) auth.setUser(answer.data);
      AccessibilityInfo.announceForAccessibility('Profile saved.');
    } catch (error) {
      console.warn('Saving the profile failed', error);
      setStatus('idle');
      setFailed(true);
    }
  };

  const gender = GENDERS.find(([value]) => value === draft.gender)?.[1];

  return (
    <>
      <KeyboardAwareScrollView
        testID="profile"
        keyboardShouldPersistTaps="handled"
        bottomOffset={24}
        contentContainerClassName="gap-4 p-4"
      >
        <View className="gap-1">
          <PageTitle>Profile</PageTitle>
          <Text className="text-sm text-muted-foreground">
            How you appear to your team.
          </Text>
        </View>
        <View className="gap-6 rounded-xl border border-border bg-card p-4">
          <ProfilePhoto user={user} onChange={auth.setUser} />
          <View className="h-px bg-border" />
          {failed && (
            <Alert variant="destructive" icon={CircleAlertIcon}>
              <AlertTitle>Couldn’t save your profile</AlertTitle>
              <AlertDescription>
                Your changes are still here. Try again.
              </AlertDescription>
            </Alert>
          )}
          <Field announce label="Full name" error={errors.fullName}>
            <Input
              testID="full-name"
              accessibilityLabel="Full name"
              autoComplete="name"
              invalid={Boolean(errors.fullName)}
              value={draft.fullName}
              onChangeText={(fullName) => edit({ fullName })}
            />
          </Field>
          <EmailField user={user} />
          <PhoneField user={user} onEdit={() => setPhoneOpen(true)} />
          <Field announce label="Date of birth" error={errors.dob}>
            <Input
              testID="dob"
              accessibilityLabel="Date of birth"
              inputMode="numeric"
              placeholder="MM/DD/YYYY"
              invalid={Boolean(errors.dob)}
              value={draft.dob}
              onChangeText={(dob) => edit({ dob: typedDate(dob) })}
              className="w-60"
            />
          </Field>
          <View className="gap-2">
            <Label>Gender</Label>
            <Pressable
              testID="gender"
              role="button"
              accessibilityLabel={`Gender: ${gender ?? 'Choose one'}`}
              onPress={() => setGenderOpen(true)}
              className="h-10 w-60 flex-row items-center justify-between rounded-md border border-input bg-background px-3 active:bg-accent"
            >
              <Text
                className={gender ? 'text-sm' : 'text-sm text-muted-foreground'}
              >
                {gender ?? 'Choose one'}
              </Text>
              <Icon
                as={ChevronDownIcon}
                className="size-4 text-muted-foreground"
              />
            </Pressable>
          </View>
          <View className="flex-row flex-wrap items-center gap-3">
            <Button
              testID="save-profile"
              disabled={!dirty || status === 'saving'}
              accessibilityState={{
                busy: status === 'saving',
                disabled: !dirty || status === 'saving',
              }}
              onPress={() => void submit()}
            >
              <Text>Save changes</Text>
            </Button>
            <View className="flex-row items-center gap-1.5">
              {status === 'saved' && (
                <Icon as={CheckIcon} className="size-4 text-muted-foreground" />
              )}
              <Text className="text-sm text-muted-foreground">
                {status === 'saving'
                  ? 'Saving…'
                  : status === 'saved'
                    ? 'Saved'
                    : dirty
                      ? 'Unsaved changes'
                      : ''}
              </Text>
            </View>
          </View>
        </View>
      </KeyboardAwareScrollView>

      <Sheet
        title="Gender"
        open={genderOpen}
        onClose={() => setGenderOpen(false)}
      >
        {GENDERS.map(([value, label]) => (
          <SheetOption
            key={value}
            label={label}
            checked={draft.gender === value}
            onPress={() => {
              edit({ gender: value });
              setGenderOpen(false);
            }}
          />
        ))}
      </Sheet>
      <PhoneDialog
        open={phoneOpen}
        onClose={() => setPhoneOpen(false)}
        current={user.isPhoneVerified ? user.phoneNumber : null}
        onVerified={() => {
          setPhoneOpen(false);
          void auth
            .refresh()
            .catch((error: unknown) =>
              console.warn('Reading the profile again failed', error),
            );
        }}
      />
      <Dialog
        title="Discard unsaved changes?"
        description="You’ve changed your profile but haven’t saved it."
        open={leaving !== null}
        onClose={() => setLeaving(null)}
      >
        <View className="gap-2">
          <Button
            testID="discard-changes"
            variant="destructive"
            onPress={() => {
              const go = leaving;
              setLeaving(null);
              go?.();
            }}
          >
            <Text>Discard changes</Text>
          </Button>
          <Button variant="outline" onPress={() => setLeaving(null)}>
            <Text>Keep editing</Text>
          </Button>
        </View>
      </Dialog>
    </>
  );
}

/** Verified or not, as a word and an icon, never color alone. */
function VerifiedBadge({ verified }: { verified: boolean }) {
  return verified ? (
    <Badge
      className="border-success-border bg-success-subtle"
      textClassName="text-success-subtle-foreground"
    >
      <Icon
        as={CircleCheckIcon}
        className="size-3 text-success-subtle-foreground"
      />
      <Text>Verified</Text>
    </Badge>
  ) : (
    <Badge
      className="border-warning-border bg-warning-subtle"
      textClassName="text-warning-subtle-foreground"
    >
      <Icon
        as={TriangleAlertIcon}
        className="size-3 text-warning-subtle-foreground"
      />
      <Text>Not verified</Text>
    </Badge>
  );
}

function EmailField({ user }: { user: UserResponseDto }) {
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2">
        <Label>Email</Label>
        <VerifiedBadge verified={user.isEmailVerified} />
      </View>
      <View className="justify-center">
        <Input
          testID="email"
          accessibilityLabel="Email"
          editable={false}
          value={user.email}
          className="bg-muted pr-9 text-muted-foreground"
        />
        <View className="absolute right-3">
          <Icon as={LockIcon} className="size-4 text-muted-foreground" />
        </View>
      </View>
      <Text className="text-sm text-muted-foreground">
        {user.isEmailVerified
          ? 'Your email can’t be changed.'
          : 'Not verified yet. Verify it to invite people. Your email can’t be changed.'}
      </Text>
    </View>
  );
}

function PhoneField({
  user,
  onEdit,
}: {
  user: UserResponseDto;
  onEdit: () => void;
}) {
  const number = user.isPhoneVerified ? user.phoneNumber : null;
  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-2">
        <Label>Phone number</Label>
        {number && <VerifiedBadge verified />}
      </View>
      {number ? (
        <View className="flex-row flex-wrap items-center gap-3">
          <Text className="text-sm">{number}</Text>
          <Button variant="outline" size="sm" onPress={onEdit}>
            <Text>Change</Text>
          </Button>
        </View>
      ) : (
        <View className="items-start gap-2">
          <Text className="text-sm text-muted-foreground">
            No phone number added.
          </Text>
          <Button
            testID="add-phone"
            variant="outline"
            size="sm"
            onPress={onEdit}
          >
            <Icon as={PlusIcon} className="size-4" />
            <Text>Add phone number</Text>
          </Button>
        </View>
      )}
    </View>
  );
}

/** Where Back goes from a screen pushed from Account (Profile, Security). */
export const ACCOUNT_TRAIL = { label: 'Account', href: '/account' } as const;
