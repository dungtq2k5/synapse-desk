import { getPermissionsAsync } from 'expo-notifications';
import { BellIcon } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { registerForPush } from '@/lib/push';
import { declineOffer, offerDue, settleOffer } from '@/lib/push-offer';

const TITLE = 'Get a notification when the team replies';

/**
 * The card above the reply box that says what notifications are for, before
 * Android's own prompt: shown when a sent question made it due and Android
 * can still ask. "Turn on notifications" opens the prompt; "Not now" puts it
 * off until the next question. It goes either way. Focus doesn't move to it.
 */
export function PushOfferCard() {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    if (!offerDue()) return;
    void getPermissionsAsync().then((permission) => {
      // Already allowed, or refused for good: nothing to offer.
      if (permission.granted || !permission.canAskAgain) settleOffer();
      else setShown(true);
    });
  }, []);

  if (!shown) return null;

  const turnOn = () => {
    settleOffer();
    setShown(false);
    registerForPush({ ask: true }).catch((error: unknown) =>
      console.warn('Push registration failed', error),
    );
  };
  const notNow = () => {
    declineOffer();
    setShown(false);
  };

  return (
    <View
      testID="push-offer"
      role="region"
      aria-label={TITLE}
      accessible={false}
      className="flex-row gap-3 rounded-xl border border-border bg-card p-3"
    >
      <Icon as={BellIcon} className="mt-0.5 size-4 text-foreground" />
      <View className="min-w-0 flex-1 gap-2">
        <View className="gap-0.5">
          <Text className="text-sm font-medium">{TITLE}</Text>
          <Text className="text-sm text-muted-foreground">
            Only for your requests. You can turn it off in Notification
            settings.
          </Text>
        </View>
        <View className="flex-row gap-2">
          <Button size="sm" onPress={turnOn}>
            <Text>Turn on notifications</Text>
          </Button>
          <Button size="sm" variant="ghost" onPress={notNow}>
            <Text>Not now</Text>
          </Button>
        </View>
      </View>
    </View>
  );
}
