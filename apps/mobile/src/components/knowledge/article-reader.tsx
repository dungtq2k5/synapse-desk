import {
  ApiError,
  documentsControllerDownloadV1,
  knowledgeControllerGetArticleV1,
  type KnowledgeArticleBlockResponseDto,
} from '@synapsedesk/api-client';
import { dayDate } from '@synapsedesk/client-logic';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Directory, File, Paths } from 'expo-file-system';
import { router } from 'expo-router';
import {
  CircleAlertIcon,
  DownloadIcon,
  TriangleAlertIcon,
} from 'lucide-react-native';
import { type ComponentRef, Fragment, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  ScrollView,
  View,
} from 'react-native';
import { Markdown } from '@/components/markdown';
import { AppHeader } from '@/components/shell/app-header';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text, TextClassContext } from '@/components/ui/text';

/** Blocks per page: the reader's paging, not the document's. */
const BLOCKS = 20;
/** The opening page: the one holding the passage, or the first. */
const OPENING = 0;
/** Room left above the cited passage when the reader scrolls to it. */
const ABOVE_CITED = 24;

const KNOWLEDGE = { label: 'Knowledge', href: '/knowledge' } as const;

/**
 * One article, read in pages of blocks, as the web's reader. Opened from a
 * citation or a passage, it starts at the page holding that passage, marks
 * it, scrolls to it and moves the screen reader there; "Show earlier
 * passages" and "Show later passages" load the pages around it, the earlier
 * ones joining above without moving what's on screen.
 */
export function ArticleReader({
  articleId,
  passage,
}: {
  articleId: string;
  passage?: string;
}) {
  const article = useInfiniteQuery({
    queryKey: ['knowledge-article', articleId, passage ?? null],
    queryFn: async ({ pageParam, signal }) => {
      const answer = await knowledgeControllerGetArticleV1(
        articleId,
        pageParam === OPENING
          ? { limit: BLOCKS, passage }
          : { page: pageParam, limit: BLOCKS },
        { signal },
      );
      if (!answer.data) throw new Error('No article');
      return answer.data;
    },
    initialPageParam: OPENING,
    getNextPageParam: ({ meta }) =>
      meta.currentPage < meta.totalPages ? meta.currentPage + 1 : undefined,
    getPreviousPageParam: ({ meta }) =>
      meta.currentPage > 1 ? meta.currentPage - 1 : undefined,
    retry: false,
  });

  // The cited block is scrolled to and takes focus once, when it first
  // appears: its offset is its list's plus its own.
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const cited = useRef<ComponentRef<typeof View>>(null);
  const offsets = useRef<{ list?: number; block?: number; done?: boolean }>({});
  const reach = (part: 'list' | 'block', y: number) => {
    const at = offsets.current;
    at[part] = y;
    if (at.done || at.list === undefined || at.block === undefined) return;
    at.done = true;
    scroll.current?.scrollTo({
      y: Math.max(0, at.list + at.block - ABOVE_CITED),
      animated: false,
    });
    if (cited.current) {
      AccessibilityInfo.sendAccessibilityEvent(cited.current, 'focus');
    }
  };

  const pages = article.data?.pages;
  const first = pages?.[0];

  const more = async (direction: 'earlier' | 'later') => {
    const result =
      direction === 'earlier'
        ? await article.fetchPreviousPage()
        : await article.fetchNextPage();
    const added = result.data?.pages.at(direction === 'earlier' ? 0 : -1);
    if (added) {
      AccessibilityInfo.announceForAccessibility(
        `${added.blocks.length} more passages loaded`,
      );
    }
  };

  if (article.isError) {
    const gone =
      article.error instanceof ApiError &&
      [400, 403, 404].includes(article.error.status);
    return (
      <View className="flex-1">
        <AppHeader trail={KNOWLEDGE} page={gone ? 'Not found' : 'Error'} />
        <View className="p-4">
          {gone ? (
            <View className="items-center gap-3 rounded-lg border border-dashed border-border px-6 py-16">
              <Text
                role="heading"
                className="text-center text-lg font-semibold"
              >
                This article isn’t available
              </Text>
              <Text className="text-center text-sm text-muted-foreground">
                It may have been removed, or you may not have access to it.
              </Text>
              <Button
                variant="outline"
                size="sm"
                onPress={() => router.navigate('/knowledge')}
              >
                <Text>Back to Knowledge</Text>
              </Button>
            </View>
          ) : (
            <Alert variant="destructive" icon={CircleAlertIcon}>
              <AlertTitle>Couldn’t load the article</AlertTitle>
              <AlertDescription>
                Something went wrong on our side. Try again in a moment.
              </AlertDescription>
              <Button
                variant="outline"
                size="sm"
                className="mt-2 self-start"
                onPress={() => void article.refetch()}
              >
                <Text>Try again</Text>
              </Button>
            </Alert>
          )}
        </View>
      </View>
    );
  }

  const opening = article.data?.pageParams.indexOf(OPENING) ?? -1;
  const citedIndex = pages?.[opening]?.passageIndex ?? null;

  return (
    <View className="flex-1">
      <AppHeader trail={KNOWLEDGE} page={first?.article.title ?? '…'} />
      {!pages || !first ? (
        <ActivityIndicator
          className="p-6"
          accessibilityLabel="Loading article"
        />
      ) : (
        <ScrollView
          ref={scroll}
          testID="article"
          // Earlier passages join above what's on screen without moving it.
          maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          contentContainerClassName="gap-5 p-4"
        >
          <View className="gap-1">
            <Text
              role="heading"
              className="text-3xl font-semibold tracking-tight"
            >
              {first.article.title}
            </Text>
            <Text className="text-sm text-muted-foreground">
              Updated {dayDate(first.article.updatedAt)}
            </Text>
          </View>
          <Download documentId={articleId} title={first.article.title} />

          {first.hasUnindexedPages && (
            <Alert variant="warning" icon={TriangleAlertIcon}>
              <AlertTitle>Some pages couldn’t be read</AlertTitle>
              <AlertDescription>
                They aren’t shown here. The original has everything.
              </AlertDescription>
            </Alert>
          )}

          {article.hasPreviousPage && (
            <Button
              testID="earlier"
              variant="outline"
              size="sm"
              disabled={article.isFetchingPreviousPage}
              onPress={() => void more('earlier')}
            >
              <Text>Show earlier passages</Text>
            </Button>
          )}

          <View
            testID="blocks"
            className="gap-4"
            onLayout={(event) => reach('list', event.nativeEvent.layout.y)}
          >
            {pages.map((page, pageIndex) =>
              page.blocks.map((block, index) => {
                const before =
                  index > 0
                    ? page.blocks[index - 1]
                    : pages[pageIndex - 1]?.blocks.at(-1);
                const isCited = pageIndex === opening && index === citedIndex;
                return (
                  <Fragment key={block.chunkIndex}>
                    {block.pageNumber !== null &&
                      block.pageNumber !== before?.pageNumber && (
                        <View className="flex-row items-center gap-2">
                          <Text className="text-xs text-muted-foreground">
                            Page {block.pageNumber}
                          </Text>
                          <View className="h-px flex-1 bg-border" />
                        </View>
                      )}
                    {isCited ? (
                      <View
                        ref={cited}
                        testID="cited"
                        accessible
                        accessibilityLabel="Cited passage"
                        onLayout={(event) =>
                          reach('block', event.nativeEvent.layout.y)
                        }
                        className="gap-1 rounded-r-md border-l-[3px] border-primary bg-accent px-4 py-3"
                      >
                        <TextClassContext.Provider value="text-base text-accent-foreground">
                          <Text className="text-xs font-medium">
                            Cited passage
                          </Text>
                          <Block block={block} />
                        </TextClassContext.Provider>
                      </View>
                    ) : (
                      <Block block={block} />
                    )}
                  </Fragment>
                );
              }),
            )}
          </View>

          {article.hasNextPage && (
            <Button
              testID="later"
              variant="outline"
              size="sm"
              disabled={article.isFetchingNextPage}
              onPress={() => void more('later')}
            >
              <Text>Show later passages</Text>
            </Button>
          )}
        </ScrollView>
      )}
    </View>
  );
}

function Block({ block }: { block: KnowledgeArticleBlockResponseDto }) {
  return <Markdown gfm>{block.contentText}</Markdown>;
}

/**
 * Saves a document's original through its short-lived link, named as the
 * link names it, and opens it outside the app: in its default app, or
 * Android's "Open with" chooser when there's none.
 */
export async function openOriginal(
  documentId: string,
  title: string,
): Promise<void> {
  const answer = await documentsControllerDownloadV1(documentId);
  if (!answer.data) throw new Error('No download link');
  const folder = new Directory(Paths.cache, 'originals', documentId);
  folder.create({ intermediates: true, idempotent: true });
  const file: File = await File.downloadFileAsync(
    answer.data.downloadUrl,
    folder,
    { idempotent: true },
  );
  // Named as the article is, which is what a viewer or the chooser shows;
  // the link names it by its storage id.
  const extension = file.extension;
  const name = title.toLowerCase().endsWith(extension.toLowerCase())
    ? title
    : `${title}${extension}`;
  if (file.name !== name) {
    const earlier = new File(folder, name);
    if (earlier.exists) earlier.delete();
    file.rename(name);
  }
  // No app for its exact type (a Markdown file, often): Android's "Open with"
  // for any app that opens files.
  if (await file.canPreview()) await file.preview();
  else await file.preview({ mimeType: '*/*' });
}

/** "Download original", and why it didn't, in one line under it. */
function Download({
  documentId,
  title,
}: {
  documentId: string;
  title: string;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const download = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await openOriginal(documentId, title);
    } catch (error) {
      console.warn('Opening the original failed', error);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View className="gap-2">
      <Button
        testID="download-original"
        variant="outline"
        size="sm"
        className="self-start"
        disabled={busy}
        onPress={() => void download()}
      >
        <Icon as={DownloadIcon} className="size-4" />
        <Text>Download original</Text>
      </Button>
      {failed && (
        <Text role="alert" className="text-xs text-destructive">
          Couldn’t download the original. Try again in a moment.
        </Text>
      )}
    </View>
  );
}
