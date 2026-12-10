import type { KnowledgeArticleResponseDto } from '@synapsedesk/api-client';
import { dayDate } from '@synapsedesk/client-logic';
import { router } from 'expo-router';
import { BookOpenIcon } from 'lucide-react-native';
import { Pressable, View } from 'react-native';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';

/** An article in a list: its title, opening the reader, and when it changed. */
export function ArticleRow({
  article,
}: {
  article: KnowledgeArticleResponseDto;
}) {
  return (
    <Pressable
      testID="article-row"
      role="link"
      accessibilityLabel={`${article.title}, updated ${dayDate(article.updatedAt)}`}
      onPress={() =>
        router.push({
          pathname: '/knowledge/[articleId]',
          params: { articleId: article.id },
        })
      }
      className="flex-row items-center gap-3 border-t border-border px-4 py-3 active:bg-accent"
    >
      <Icon as={BookOpenIcon} className="size-4 text-muted-foreground" />
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="text-sm text-primary">
          {article.title}
        </Text>
        <Text className="text-xs text-muted-foreground">
          Updated {dayDate(article.updatedAt)}
        </Text>
      </View>
    </Pressable>
  );
}
