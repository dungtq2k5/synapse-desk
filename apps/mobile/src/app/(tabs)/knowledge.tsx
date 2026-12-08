import { View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AppHeader } from '@/components/shell/app-header';
import { PageTitle } from '@/components/shell/page-title';

/** The organization's knowledge base. */
export default function KnowledgeScreen() {
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-background">
      <AppHeader page="Knowledge" />
      <View className="p-4">
        <PageTitle>Knowledge</PageTitle>
      </View>
    </SafeAreaView>
  );
}
