import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AppHeader } from '@/components/shell/app-header';
import { PageTitle } from '@/components/shell/page-title';

/** The person's notifications. */
export default function NotificationsScreen() {
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-background">
      <AppHeader page="Notifications" />
      <View className="p-4">
        <PageTitle>Notifications</PageTitle>
      </View>
    </SafeAreaView>
  );
}
