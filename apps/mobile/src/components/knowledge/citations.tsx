import type { DraftCitationResponseDto } from '@synapsedesk/api-client';
import { router, type Href } from 'expo-router';
import { BookOpenIcon } from 'lucide-react-native';
import { Pressable, View } from 'react-native';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/** Where a passage opens: the reader, at the page of blocks holding it. */
export function passageHref(documentId: string, chunkId: string): Href {
  return {
    pathname: '/knowledge/[articleId]',
    params: { articleId: documentId, passage: chunkId },
  };
}

/**
 * An answer's sources, numbered as its text cites them; each opens the
 * reader at its passage, and is named by what it shows ("[1] Remote Work
 * Policy.pdf, p. 4"). Their edge follows the surface they sit on.
 */
export function Citations({
  citations,
  surface = 'ai',
}: {
  citations: DraftCitationResponseDto[];
  surface?: 'ai' | 'neutral';
}) {
  return (
    <View className="gap-1">
      <Text className="text-xs font-medium">Sources</Text>
      <View className="flex-row flex-wrap gap-2">
        {citations.map((citation, index) => {
          const page =
            citation.pageNumber !== null ? `, p. ${citation.pageNumber}` : '';
          return (
            <Pressable
              key={citation.chunkId}
              role="link"
              accessibilityLabel={`[${index + 1}] ${citation.documentTitle}${page}`}
              onPress={() =>
                router.push(passageHref(citation.documentId, citation.chunkId))
              }
              className={cn(
                'max-w-full flex-row items-center gap-1 rounded-sm border px-1.5 py-0.5 active:bg-accent',
                surface === 'ai' ? 'border-author-ai-border' : 'border-input',
              )}
            >
              <Text className="font-mono text-xs">[{index + 1}]</Text>
              <Icon as={BookOpenIcon} className="size-3" />
              <Text numberOfLines={1} className="shrink font-mono text-xs">
                {citation.documentTitle}
                {page}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
