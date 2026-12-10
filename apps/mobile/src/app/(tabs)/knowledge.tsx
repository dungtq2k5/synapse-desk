import { SafeAreaView } from 'react-native-safe-area-context';
import { KnowledgeView } from '@/components/knowledge/knowledge-view';
import { AppHeader } from '@/components/shell/app-header';

/** The organization's knowledge base: search, its answer, and the articles. */
export default function KnowledgeScreen() {
  return (
    <SafeAreaView edges={['top']} className="flex-1 bg-background">
      <AppHeader page="Knowledge" />
      <KnowledgeView />
    </SafeAreaView>
  );
}
