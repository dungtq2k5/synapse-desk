import { SafeAreaView } from 'react-native-safe-area-context';
import { NotificationFeed } from '@/components/notifications/feed';
import { AppHeader } from '@/components/shell/app-header';

/** The person's notifications. */
export default function NotificationsScreen() {
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-background">
      <AppHeader page="Notifications" />
      <NotificationFeed />
    </SafeAreaView>
  );
}
