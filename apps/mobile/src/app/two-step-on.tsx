import { SafeAreaView } from 'react-native-safe-area-context';
import { SECURITY_TRAIL } from '@/components/account/security-view';
import { TurnOnTwoStep } from '@/components/account/turn-on-two-step';
import { AppHeader } from '@/components/shell/app-header';

/** Turning two-step verification on, from Security. */
export default function TurnOnTwoStepScreen() {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <AppHeader trail={SECURITY_TRAIL} page="Turn on two-step verification" />
      <TurnOnTwoStep />
    </SafeAreaView>
  );
}
