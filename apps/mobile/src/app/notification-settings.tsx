import { SafeAreaView } from 'react-native-safe-area-context';
import { NotificationPreferences } from '@/components/notifications/preferences';
import { AppHeader } from '@/components/shell/app-header';

/** How the person hears about each type, per channel. Opened from Account or the feed. */
export default function NotificationSettingsScreen() {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <AppHeader
        trail={{ label: 'Account', href: '/account' }}
        page="Notification settings"
      />
      <NotificationPreferences />
    </SafeAreaView>
  );
}
