import { useLocalSearchParams } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArticleReader } from '@/components/knowledge/article-reader';

/** One article, at its cited passage when one is named. */
export default function ArticleScreen() {
  const { articleId, passage } = useLocalSearchParams<{
    articleId: string;
    passage?: string;
  }>();
  return (
    <SafeAreaView className="flex-1 bg-background">
      <ArticleReader articleId={articleId} passage={passage} />
    </SafeAreaView>
  );
}
