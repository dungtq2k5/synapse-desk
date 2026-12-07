import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AskView } from '@/components/ask/ask-view';
import { AppHeader } from '@/components/shell/app-header';

/** Ask, the signed-in home: a question becomes a conversation the AI answers first. */
export default function AskScreen() {
  return (
    <SafeAreaView className="flex-1 bg-background">
      <AppHeader crumbs={[{ label: 'Ask' }]} />
      <KeyboardAwareScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        bottomOffset={24}
      >
        <AskView />
      </KeyboardAwareScrollView>
    </SafeAreaView>
  );
}
