import { SafeAreaView } from 'react-native-safe-area-context';
import { AppHeader } from '@/components/shell/app-header';
import { RequestList } from '@/components/tickets/request-list';

/** An end user's requests: every ticket they raised, however it started. */
export default function RequestsScreen() {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <AppHeader crumbs={[{ label: 'My requests' }]} />
      <RequestList />
    </SafeAreaView>
  );
}
