import { ScrollView } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AccountView } from '@/components/account/account-view';
import { AppHeader } from '@/components/shell/app-header';

/** Who is signed in, to which organization, and signing out. */
export default function AccountScreen() {
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-background">
      <AppHeader page="Account" />
      <ScrollView>
        <AccountView />
      </ScrollView>
    </SafeAreaView>
  );
}
