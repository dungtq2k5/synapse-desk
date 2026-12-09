import { SafeAreaView } from 'react-native-safe-area-context';
import { PROFILE_TRAIL, ProfileView } from '@/components/account/profile-view';
import { AppHeader } from '@/components/shell/app-header';

/** The person's profile, from Account. */
export default function ProfileScreen() {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <AppHeader trail={PROFILE_TRAIL} page="Profile" />
      <ProfileView />
    </SafeAreaView>
  );
}
