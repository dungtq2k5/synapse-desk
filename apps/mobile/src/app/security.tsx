import { SafeAreaView } from 'react-native-safe-area-context';
import { ACCOUNT_TRAIL } from '@/components/account/profile-view';
import { SecurityView } from '@/components/account/security-view';
import { AppHeader } from '@/components/shell/app-header';

/** The person's password, two-step verification and sessions, from Account. */
export default function SecurityScreen() {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <AppHeader trail={ACCOUNT_TRAIL} page="Security" />
      <SecurityView />
    </SafeAreaView>
  );
}
