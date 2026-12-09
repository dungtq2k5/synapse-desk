import {
  getSessionsControllerListV1QueryKey,
  sessionsControllerRevokeAllTrustV1,
  sessionsControllerRevokeTrustV1,
  sessionsControllerRevokeV1,
  useSessionsControllerListV1,
  type SessionResponseDto,
} from '@synapsedesk/api-client';
import {
  calendarDate,
  calendarTime,
  deviceName,
} from '@synapsedesk/client-logic';
import { useQueryClient } from '@tanstack/react-query';
import {
  LaptopIcon,
  LogOutIcon,
  MonitorIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
} from 'lucide-react-native';
import { useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { serverMessage } from '@/components/ticket/message-tools';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';
import { SectionCard } from './section-card';

/** The name a session goes by: the one given at sign-in, or its browser's. */
export const sessionName = (session: SessionResponseDto): string =>
  session.deviceName ?? deviceName(session.userAgent);

/** A session's device, by its user agent, as the web tells them apart. */
function deviceIcon(userAgent: string) {
  return /iPhone|iPad|Android/.test(userAgent)
    ? SmartphoneIcon
    : /Mac OS X|Macintosh/.test(userAgent)
      ? LaptopIcon
      : MonitorIcon;
}

/** A failure shown where it happened: the web's toast, inline. */
type Failed = { at: string; title: string; message: string };

/**
 * Where you're signed in, as the web's section: each session, this one
 * marked, with its trust and expiry. Another session can be signed out and
 * any can lose its trust; this one is left by signing out. Signing out
 * everywhere asks first, removes this phone from pushes, and returns to
 * sign-in. A failure shows under what failed, in the server's words.
 */
export function SessionsSection() {
  const queryClient = useQueryClient();
  const auth = useAuth();
  const sessions = useSessionsControllerListV1();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<Failed | null>(null);
  const [confirming, setConfirming] = useState(false);
  const list = sessions.data?.data ?? [];

  const act = async (
    at: string,
    call: () => Promise<unknown>,
    done: string,
    title: string,
  ) => {
    setBusy(at);
    setFailed(null);
    try {
      await call();
      AccessibilityInfo.announceForAccessibility(done);
      await queryClient.invalidateQueries({
        queryKey: getSessionsControllerListV1QueryKey(),
      });
    } catch (error) {
      setFailed({ at, title, message: serverMessage(error) });
    }
    setBusy(null);
  };

  const signOutEverywhere = async () => {
    setBusy('everywhere');
    setFailed(null);
    try {
      await auth.signOutEverywhere();
    } catch (error) {
      setBusy(null);
      setConfirming(false);
      setFailed({
        at: 'everywhere',
        title: 'Couldn’t sign out everywhere',
        message: serverMessage(error),
      });
    }
  };

  const failure = (at: string) =>
    failed?.at === at && (
      <View role="alert" className="gap-0.5">
        <Text className="text-sm font-medium text-destructive">
          {failed.title}
        </Text>
        <Text className="text-sm text-destructive">{failed.message}</Text>
      </View>
    );

  return (
    <SectionCard title="Sessions" lead="Where you’re signed in.">
      {sessions.isPending ? (
        <SessionsSkeleton />
      ) : (
        <View testID="sessions" className="rounded-lg border border-border">
          {list.map((session, index) => {
            const name = sessionName(session);
            return (
              <View
                key={session.id}
                testID="session"
                className={cn(
                  'gap-3 p-4',
                  index > 0 && 'border-t border-border',
                )}
              >
                <Icon
                  as={deviceIcon(session.userAgent)}
                  className="size-5 text-muted-foreground"
                />
                <View className="gap-1">
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Text className="text-sm font-medium">{name}</Text>
                    {session.current && (
                      <Badge variant="secondary">
                        <Text>This device</Text>
                      </Badge>
                    )}
                  </View>
                  {session.isTrusted && session.trustedUntil && (
                    <Badge
                      className="self-start border-transparent bg-accent"
                      textClassName="text-accent-foreground"
                    >
                      <Icon
                        as={ShieldCheckIcon}
                        className="size-3 text-accent-foreground"
                      />
                      <Text>{`Trusted until ${calendarDate(session.trustedUntil)}`}</Text>
                    </Badge>
                  )}
                  <Text className="text-sm text-muted-foreground">
                    {`${session.ipAddress} · Signed in ${calendarTime(session.createdAt)} · Expires ${calendarDate(session.expiresAt)}`}
                  </Text>
                </View>
                {(session.isTrusted || !session.current) && (
                  <View className="flex-row flex-wrap items-center gap-2">
                    {session.isTrusted && (
                      <Button
                        variant="ghost"
                        size="sm"
                        accessibilityLabel={`Remove trust from ${name}`}
                        disabled={busy !== null}
                        onPress={() =>
                          void act(
                            session.id,
                            () => sessionsControllerRevokeTrustV1(session.id),
                            `${name} is no longer trusted`,
                            'Couldn’t remove trust',
                          )
                        }
                      >
                        <Text>Remove trust</Text>
                      </Button>
                    )}
                    {!session.current && (
                      <Button
                        testID="sign-out-session"
                        variant="outline"
                        size="sm"
                        accessibilityLabel={`Sign out of ${name}`}
                        disabled={busy !== null}
                        onPress={() =>
                          void act(
                            session.id,
                            () => sessionsControllerRevokeV1(session.id),
                            `Signed out of ${name}`,
                            'Couldn’t sign out that session',
                          )
                        }
                      >
                        <Icon as={LogOutIcon} className="size-4" />
                        <Text>Sign out</Text>
                      </Button>
                    )}
                  </View>
                )}
                {failure(session.id)}
              </View>
            );
          })}
        </View>
      )}
      <View className="gap-3">
        {list.some((session) => session.isTrusted) && (
          <Button
            testID="remove-all-trust"
            variant="outline"
            className="self-start"
            disabled={busy !== null}
            onPress={() =>
              void act(
                'trust-all',
                () => sessionsControllerRevokeAllTrustV1(),
                'Trusted devices removed',
                'Couldn’t remove trusted devices',
              )
            }
          >
            <Text>Remove all trusted devices</Text>
          </Button>
        )}
        {failure('trust-all')}
        <Button
          testID="sign-out-everywhere"
          variant="destructive-outline"
          className="self-start"
          disabled={busy !== null}
          onPress={() => setConfirming(true)}
        >
          <Icon as={LogOutIcon} className="size-4 text-destructive" />
          <Text>Sign out everywhere</Text>
        </Button>
        {failure('everywhere')}
      </View>
      <Dialog
        title="Sign out everywhere?"
        description="This ends every session, including this one. You’ll need to sign in again."
        open={confirming}
        onClose={() => setConfirming(false)}
      >
        <View className="gap-2">
          <Button
            testID="confirm-sign-out-everywhere"
            variant="destructive"
            disabled={busy === 'everywhere'}
            accessibilityState={{
              busy: busy === 'everywhere',
              disabled: busy === 'everywhere',
            }}
            onPress={() => void signOutEverywhere()}
          >
            <Icon as={LogOutIcon} className="size-4" />
            <Text>Sign out everywhere</Text>
          </Button>
          <Button variant="outline" onPress={() => setConfirming(false)}>
            <Text>Cancel</Text>
          </Button>
        </View>
      </Dialog>
    </SectionCard>
  );
}

/** The list loading, as the web's skeleton: shapes, no words. */
function SessionsSkeleton() {
  return (
    <View
      testID="sessions-loading"
      accessibilityState={{ busy: true }}
      className="gap-4 rounded-lg border border-border p-4"
    >
      {[0, 1, 2].map((row) => (
        <View key={row} className="flex-row gap-3">
          <View className="size-5 rounded-md bg-muted" />
          <View className="flex-1 gap-2">
            <View className="h-3 w-3/4 rounded-full bg-muted" />
            <View className="h-3 w-1/2 rounded-full bg-muted" />
          </View>
        </View>
      ))}
    </View>
  );
}
