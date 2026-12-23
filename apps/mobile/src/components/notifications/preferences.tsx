import {
  notificationsControllerUpdatePreferenceV1,
  useNotificationsControllerListPreferencesV1,
  type PreferenceResponseDto,
  type UpdatePreferenceDto,
} from '@synapsedesk/api-client';
import {
  NOTIFICATION_GROUPS,
  NOTIFICATION_TYPE_DISPLAY,
  typesFor,
} from '@synapsedesk/client-logic';
import type {
  NotificationType,
  PreferenceSource,
} from '@synapsedesk/contracts';
import {
  BellIcon,
  BellOffIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  ExternalLinkIcon,
  InfoIcon,
  MailIcon,
  SmartphoneIcon,
  VibrateIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { Fragment, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  ScrollView,
  View,
} from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Sheet, SheetOption } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { usePushAllowed } from '@/lib/use-push';
import { cn } from '@/lib/utils';

/**
 * The channels, in the frame's order. Push is the app's own: the web doesn't
 * show it, and it's the phone's channel.
 */
export const CHANNELS = [
  { channel: 'IN_APP', name: 'In-app', icon: BellIcon },
  { channel: 'PUSH', name: 'Push', icon: VibrateIcon },
  { channel: 'EMAIL', name: 'Email', icon: MailIcon },
  { channel: 'SMS', name: 'SMS', icon: SmartphoneIcon },
] as const satisfies readonly {
  channel: UpdatePreferenceDto['channel'];
  name: string;
  icon: LucideIcon;
}[];
type Channel = (typeof CHANNELS)[number]['channel'];
type Row = NotificationType | '*';
type Change = Pick<UpdatePreferenceDto, 'isEnabled' | 'digest'>;

const DIGESTS = { IMMEDIATE: 'Right away', HOURLY: 'Hourly', DAILY: 'Daily' };
type Digest = keyof typeof DIGESTS;

const SOURCE: Record<`${PreferenceSource}`, string> = {
  EXPLICIT: 'Set by you',
  WILDCARD: 'From “All types”',
  DEFAULT: 'Default',
};

const label = (row: Row) =>
  row === '*' ? 'All types' : NOTIFICATION_TYPE_DISPLAY[row].label;

const description = (row: Row) =>
  row === '*'
    ? 'Sets every type on a channel at once. A type you set yourself keeps its own setting.'
    : NOTIFICATION_TYPE_DISPLAY[row].description;

/**
 * How someone hears about each type, per channel, as the web's phone layout:
 * a card per group, a line per channel with its switch (and for email, how
 * often), saved as it's changed, each saying where its value comes from.
 * Plus Push. While Android doesn't allow the app's notifications, an alert
 * says so with a way to Android settings, and the Push switches are dimmed
 * and inert, their saved value kept. The groups offered are an end user's:
 * Tickets.
 */
export function NotificationPreferences() {
  const auth = useAuth();
  const phone =
    auth.state.status === 'signed-in' && auth.state.me.user.isPhoneVerified;
  const pushAllowed = usePushAllowed();
  const list = useNotificationsControllerListPreferencesV1();
  const [saving, setSaving] = useState<'saving' | 'saved' | null>(null);
  const [failed, setFailed] = useState(false);
  // Changes not yet confirmed, shown in place of the server's value.
  const [pending, setPending] = useState<
    Record<string, Partial<PreferenceResponseDto>>
  >({});

  const stored = new Map(
    (list.data?.data ?? []).map((item) => [
      `${item.type}|${item.channel}`,
      item,
    ]),
  );
  const cell = (row: Row, channel: Channel) => {
    const key = `${row}|${channel}`;
    const base = stored.get(key);
    return base ? { ...base, ...pending[key] } : null;
  };

  const save = async (row: Row, channel: Channel, change: Change) => {
    const key = `${row}|${channel}`;
    setPending((current) => ({
      ...current,
      [key]: { ...change, source: 'EXPLICIT' },
    }));
    setSaving('saving');
    setFailed(false);
    try {
      await notificationsControllerUpdatePreferenceV1({
        type: row,
        channel,
        ...change,
      });
      await list.refetch();
      setSaving('saved');
    } catch {
      setSaving(null);
      setFailed(true);
    } finally {
      setPending((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
  };

  const rows: { group: string | null; types: Row[] }[] = [
    { group: null, types: ['*'] },
    ...NOTIFICATION_GROUPS.map((group) => ({
      group,
      types: typesFor(false).filter(
        (type) => NOTIFICATION_TYPE_DISPLAY[type].group === group,
      ),
    })).filter(({ types }) => types.length > 0),
  ];

  return (
    <ScrollView contentContainerClassName="gap-3 p-4">
      <View className="gap-1.5">
        <Text role="heading" className="text-3xl font-semibold tracking-tight">
          Notification settings
        </Text>
        <Text className="text-sm text-muted-foreground">
          Choose how you hear about things. Changes save as you make them.
        </Text>
        <View
          role="status"
          accessibilityLiveRegion="polite"
          className="flex-row items-center gap-1.5"
        >
          {saving === 'saving' && (
            <>
              <ActivityIndicator size="small" />
              <Text className="text-sm text-muted-foreground">Saving…</Text>
            </>
          )}
          {saving === 'saved' && (
            <>
              <Icon as={CheckIcon} className="size-4 text-muted-foreground" />
              <Text className="text-sm text-muted-foreground">Saved</Text>
            </>
          )}
        </View>
      </View>

      {failed && (
        <Text role="alert" className="text-sm text-destructive">
          Couldn’t save that change. It’s back to how it was. Try again in a
          moment.
        </Text>
      )}

      {pushAllowed === false && (
        <Alert variant="warning" icon={BellOffIcon}>
          <AlertTitle>Notifications are off on this phone</AlertTitle>
          <AlertDescription>
            Replies still appear here and in Alerts. To get them as
            notifications, allow them in Android settings.
          </AlertDescription>
          <Button
            variant="outline"
            size="sm"
            className="mt-2 self-start"
            onPress={() => void Linking.openSettings()}
          >
            <Icon as={ExternalLinkIcon} className="size-4" />
            <Text>Open Android settings</Text>
          </Button>
        </Alert>
      )}

      <Alert variant="info" icon={InfoIcon}>
        <AlertTitle>Some notifications are for administrators</AlertTitle>
        <AlertDescription>
          Usage, billing and integration notifications go only to people who
          manage the organization.
        </AlertDescription>
      </Alert>

      {!phone && (
        <Text className="text-sm text-muted-foreground">
          SMS: verify a phone number to get texts.
        </Text>
      )}

      {list.isError && !list.data ? (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertDescription>
            Something went wrong on our side. Try again in a moment.
          </AlertDescription>
          <Button
            variant="outline"
            size="sm"
            className="mt-2 self-start"
            onPress={() => void list.refetch()}
          >
            <Text>Try again</Text>
          </Button>
        </Alert>
      ) : !list.data ? (
        <ActivityIndicator accessibilityLabel="Loading notification settings" />
      ) : (
        rows.map(({ group, types }) => (
          <Fragment key={group ?? 'all'}>
            {group && (
              <Text
                role="heading"
                className="pt-2 text-sm font-medium text-muted-foreground"
              >
                {group}
              </Text>
            )}
            <View
              accessibilityLabel={group ?? undefined}
              className="overflow-hidden rounded-[12px] border border-border bg-card"
            >
              {types.map((row, index) => (
                <View
                  key={row}
                  role="group"
                  accessibilityLabel={label(row)}
                  className={cn(
                    'gap-1 px-3.5 py-3',
                    index > 0 && 'border-t border-border',
                  )}
                >
                  <Text className="text-sm font-medium">{label(row)}</Text>
                  <Text className="text-xs font-medium tracking-[0.12px] text-muted-foreground">
                    {description(row)}
                  </Text>
                  {CHANNELS.map(({ channel, name, icon }) => (
                    <View
                      key={channel}
                      className="flex-row items-start gap-2 py-1.5"
                    >
                      <View className="flex-1 flex-row items-center gap-2">
                        <Icon as={icon} className="size-4 text-foreground" />
                        <Text className="text-sm">{name}</Text>
                      </View>
                      <PreferenceCell
                        row={row}
                        channel={channel}
                        value={cell(row, channel)}
                        off={
                          channel === 'SMS'
                            ? !phone && 'sms'
                            : channel === 'PUSH' &&
                              pushAllowed === false &&
                              'push'
                        }
                        onSave={(change) => void save(row, channel, change)}
                      />
                    </View>
                  ))}
                </View>
              ))}
            </View>
          </Fragment>
        ))
      )}
    </ScrollView>
  );
}

/**
 * One type on one channel: its switch, email's how-often, and where the
 * value comes from. `off` says why it can't be changed here: no verified
 * phone for SMS, or Android not allowing Push (then "Off on this phone"
 * replaces the source).
 */
function PreferenceCell({
  row,
  channel,
  value,
  off,
  onSave,
}: {
  row: Row;
  channel: Channel;
  value: PreferenceResponseDto | null;
  off: 'sms' | 'push' | false;
  onSave: (change: Change) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  if (!value) return null;
  const name = CHANNELS.find((each) => each.channel === channel)!.name;
  const digest: Digest =
    value.digest in DIGESTS ? (value.digest as Digest) : 'IMMEDIATE';

  return (
    <View className="items-end gap-1">
      <View className="flex-row items-center gap-2">
        <Switch
          testID={`switch-${row}-${channel}`}
          accessibilityLabel={
            off === 'push'
              ? `${label(row)}, ${name}, off on this phone`
              : `${label(row)}, ${name}`
          }
          accessibilityHint={
            off === 'sms' ? 'Verify a phone number to get texts.' : undefined
          }
          checked={value.isEnabled}
          disabled={Boolean(off)}
          onCheckedChange={(isEnabled) => onSave({ isEnabled })}
        />
        {channel === 'EMAIL' && (
          <Pressable
            role="button"
            accessibilityLabel={`${label(row)}, Email, how often: ${DIGESTS[digest]}`}
            accessibilityState={{ disabled: !value.isEnabled }}
            disabled={!value.isEnabled}
            onPress={() => setChoosing(true)}
            className={cn(
              'h-6 flex-row items-center gap-1 rounded-md border border-input bg-background px-2 active:bg-accent',
              !value.isEnabled && 'opacity-50',
            )}
          >
            <Text className="text-sm font-medium">{DIGESTS[digest]}</Text>
            <Icon as={ChevronDownIcon} className="size-4 text-foreground" />
          </Pressable>
        )}
      </View>
      <Text
        className={cn(
          'text-xs font-medium tracking-[0.12px] text-muted-foreground',
          value.source === 'EXPLICIT' && off !== 'push' && 'text-foreground',
        )}
      >
        {off === 'push' ? 'Off on this phone' : SOURCE[value.source]}
      </Text>
      {channel === 'EMAIL' && (
        <Sheet
          title={`${label(row)}, Email, how often`}
          open={choosing}
          onClose={() => setChoosing(false)}
        >
          {(Object.keys(DIGESTS) as Digest[]).map((each) => (
            <SheetOption
              key={each}
              label={DIGESTS[each]}
              checked={each === digest}
              onPress={() => {
                setChoosing(false);
                if (each !== digest) onSave({ digest: each });
              }}
            />
          ))}
        </Sheet>
      )}
    </View>
  );
}
