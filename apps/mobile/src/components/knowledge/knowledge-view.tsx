import {
  ApiError,
  knowledgeControllerAskV1,
  knowledgeControllerSearchV1,
  useKnowledgeControllerListArticlesV1,
  type KnowledgeAskResponseDto,
  type RetrievedChunkResponseDto,
} from '@synapsedesk/api-client';
import { matchParts } from '@synapsedesk/client-logic';
import { MAX_KNOWLEDGE_QUERY_LENGTH } from '@synapsedesk/contracts';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { router } from 'expo-router';
import {
  BookOpenIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  FileTextIcon,
  FilterIcon,
  InfoIcon,
  MessageCircleIcon,
  SearchIcon,
  SearchXIcon,
  SparklesIcon,
  XIcon,
  ZapOffIcon,
  type LucideIcon,
} from 'lucide-react-native';
import {
  type ComponentRef,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Pressable,
  TextInput,
  View,
} from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { Markdown } from '@/components/markdown';
import { PageTitle } from '@/components/shell/page-title';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text, TextClassContext } from '@/components/ui/text';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';
import { ArticleRow } from './article-row';
import { Citations, passageHref } from './citations';

const ARTICLES_PAGE = 8;

/** `value`, once it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/**
 * Knowledge, as the web's end user has it: a search of the organization's
 * documents. The passages follow the typing, sent once it pauses; the AI's
 * answer is asked only from the keyboard's search key or "Ask AI about
 * this", since every answer is a metered generation. Before a search, the
 * articles.
 */
export function KnowledgeView() {
  const auth = useAuth();
  const organization =
    (auth.state.status === 'signed-in' && auth.state.me.organizationName) ||
    'your organization';
  const [typed, setTyped] = useState('');
  const settled = useDebounced(typed.trim(), 400);
  // Set on asking, so the passages follow at once rather than after the pause.
  const [submitted, setSubmitted] = useState('');
  const current = typed.trim();
  // Cleared at once, rather than once the pause has passed.
  const query = !current ? '' : submitted === current ? current : settled;
  const [asked, setAsked] = useState('');
  const answer = useQuery({
    queryKey: ['knowledge-ask', asked],
    queryFn: async ({ signal }) =>
      (await knowledgeControllerAskV1({ message: asked }, { signal })).data,
    enabled: asked !== '',
    retry: false,
    staleTime: Infinity,
    // An answered question survives a detour to another screen.
    gcTime: 30 * 60_000,
  });
  const showsAnswer = asked !== '' && asked === query;
  const input = useRef<ComponentRef<typeof TextInput>>(null);

  const ask = () => {
    if (!current) return;
    setSubmitted(current);
    // The same question again: a failed answer is asked again, an answered
    // one is already on screen and costs nothing.
    if (current === asked && answer.isError) void answer.refetch();
    else setAsked(current);
  };
  const clear = () => {
    setTyped('');
    setAsked('');
    input.current?.focus();
  };

  return (
    <KeyboardAwareScrollView
      testID="knowledge"
      keyboardShouldPersistTaps="handled"
      bottomOffset={24}
      contentContainerClassName="gap-5 p-4"
    >
      <View className="gap-1">
        <PageTitle>Knowledge</PageTitle>
        <Text className="text-sm text-muted-foreground">
          {`Search ${organization}’s documents. Ask AI for an answer drawn from the passages it finds.`}
        </Text>
      </View>

      <View className="gap-2">
        <View className="justify-center">
          <View className="absolute left-3.5 z-10">
            <Icon as={SearchIcon} className="size-4 text-muted-foreground" />
          </View>
          <TextInput
            ref={input}
            testID="knowledge-search"
            accessibilityLabel="Search the knowledge base"
            accessibilityHint={
              query && !showsAnswer
                ? 'Passages update as you type. Press Enter to ask AI about it.'
                : undefined
            }
            placeholder="Search the knowledge base"
            maxLength={MAX_KNOWLEDGE_QUERY_LENGTH}
            returnKeyType="search"
            submitBehavior="blurAndSubmit"
            value={typed}
            onChangeText={setTyped}
            onSubmitEditing={ask}
            textAlignVertical="center"
            className="py-0 h-11 rounded-md border border-input bg-background pl-10 pr-11 font-sans text-base text-foreground placeholder:text-muted-foreground"
          />
          {typed !== '' && (
            <Button
              variant="ghost"
              size="icon"
              accessibilityLabel="Clear search"
              className="absolute right-0"
              onPress={clear}
            >
              <Icon as={XIcon} className="size-4" />
            </Button>
          )}
        </View>
        {query !== '' && !showsAnswer && (
          <Text className="text-sm text-muted-foreground">
            Passages update as you type. Press Enter to ask AI about it.
          </Text>
        )}
      </View>

      {query ? (
        <>
          {showsAnswer && (
            <AnswerCard
              query={asked}
              organization={organization}
              state={answer}
              onRetry={() => void answer.refetch()}
            />
          )}
          <Results
            key={query}
            query={query}
            onAsk={showsAnswer ? undefined : ask}
            onBrowse={clear}
          />
        </>
      ) : (
        <Articles organization={organization} />
      )}
    </KeyboardAwareScrollView>
  );
}

/** "Ask AI about this": the passages' own way to ask, beside their count. */
function AskButton({ onAsk }: { onAsk: () => void }) {
  return (
    <Button testID="ask-ai" variant="outline" size="sm" onPress={onAsk}>
      <Icon as={SparklesIcon} className="size-4" />
      <Text>Ask AI about this</Text>
    </Button>
  );
}

/**
 * The passages for a query. `onAsk`, when given, offers to ask the AI about
 * it: beside the count, and in the empty state, so a miss can still be asked.
 */
function Results({
  query,
  onAsk,
  onBrowse,
}: {
  query: string;
  onAsk?: () => void;
  onBrowse: () => void;
}) {
  const search = useQuery({
    queryKey: ['knowledge-search', query],
    queryFn: async ({ signal }) =>
      (await knowledgeControllerSearchV1({ query }, { signal })).data,
    retry: false,
    staleTime: 60_000,
  });
  const chunks = search.data?.chunks;

  useEffect(() => {
    if (chunks && chunks.length > 0) {
      AccessibilityInfo.announceForAccessibility(
        `${chunks.length} passages found`,
      );
    }
  }, [chunks]);

  if (search.isError) {
    return (
      <Alert variant="destructive" icon={CircleAlertIcon}>
        <AlertTitle>Couldn’t search the knowledge base</AlertTitle>
        <AlertDescription>
          Something went wrong on our side. Try again in a moment.
        </AlertDescription>
        <Button
          variant="outline"
          size="sm"
          className="mt-2 self-start"
          onPress={() => void search.refetch()}
        >
          <Text>Try again</Text>
        </Button>
      </Alert>
    );
  }
  if (!chunks) {
    return <ActivityIndicator accessibilityLabel="Searching" />;
  }
  if (chunks.length === 0) {
    return (
      <Empty
        icon={SearchXIcon}
        title={`No passages match “${query}”`}
        description="Try other words, or browse the articles."
      >
        <View className="flex-row flex-wrap justify-center gap-2">
          {onAsk && <AskButton onAsk={onAsk} />}
          <Button variant="outline" size="sm" onPress={onBrowse}>
            <Icon as={BookOpenIcon} className="size-4" />
            <Text>Browse articles</Text>
          </Button>
        </View>
      </Empty>
    );
  }
  return (
    <View accessibilityLabel="Passages" className="gap-4">
      {search.data?.degraded === 'LEXICAL_ONLY' && (
        <Alert variant="info" icon={InfoIcon}>
          <AlertDescription>
            Search was limited, so these may be less relevant.
          </AlertDescription>
        </Alert>
      )}
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Text className="text-sm text-muted-foreground">
          {chunks.length === 1 ? '1 passage' : `${chunks.length} passages`}
        </Text>
        {onAsk && <AskButton onAsk={onAsk} />}
      </View>
      <View>
        {chunks.map((chunk, index) => (
          <Passage
            key={chunk.chunkId}
            chunk={chunk}
            query={query}
            first={index === 0}
          />
        ))}
      </View>
    </View>
  );
}

function Passage({
  chunk,
  query,
  first,
}: {
  chunk: RetrievedChunkResponseDto;
  query: string;
  first: boolean;
}) {
  return (
    <Pressable
      role="link"
      accessibilityLabel={`${chunk.documentTitle}${chunk.pageNumber !== null ? `, p. ${chunk.pageNumber}` : ''}`}
      onPress={() => router.push(passageHref(chunk.documentId, chunk.chunkId))}
      className={cn(
        'gap-1.5 border-b border-border py-4 active:bg-accent',
        first && 'pt-0',
      )}
    >
      <View className="flex-row items-center gap-2">
        <Icon as={FileTextIcon} className="size-4 text-muted-foreground" />
        <Text numberOfLines={1} className="shrink text-sm text-primary">
          {chunk.documentTitle}
        </Text>
        {chunk.pageNumber !== null && (
          <Text className="text-xs text-muted-foreground">
            p. {chunk.pageNumber}
          </Text>
        )}
      </View>
      <Text numberOfLines={4} className="text-sm">
        {/* One paragraph, as the web's shows it. */}
        {matchParts(chunk.contentText.replace(/\s+/g, ' '), query).map(
          ({ text, marked }, index) =>
            marked ? (
              // Heavier and underlined, so it doesn't rely on color.
              <Text key={index} className="text-sm font-semibold underline">
                {text}
              </Text>
            ) : (
              text
            ),
        )}
      </Text>
    </Pressable>
  );
}

type AnswerState = {
  data: KnowledgeAskResponseDto | undefined;
  error: unknown;
  isPending: boolean;
  isError: boolean;
};

/**
 * The AI's answer to the asked question, on the AI surface. With the
 * allowance used up (402) the card steps aside for one muted line. Nothing
 * here holds back the passages.
 */
function AnswerCard({
  query,
  organization,
  state,
  onRetry,
}: {
  query: string;
  organization: string;
  state: AnswerState;
  onRetry: () => void;
}) {
  const answer = state.data;
  const status = answer?.status;
  // The cap arrives as a 402: `/knowledge/ask` answers with DOC_ANSWER,
  // DOC_MISSING or REFUSED only.
  const atCap = state.error instanceof ApiError && state.error.status === 402;

  useEffect(() => {
    if (answer) AccessibilityInfo.announceForAccessibility('AI answer ready');
  }, [answer]);

  if (atCap) {
    return (
      <View className="flex-row items-center gap-2">
        <Icon as={ZapOffIcon} className="size-4 text-muted-foreground" />
        <Text className="flex-1 text-sm text-muted-foreground">
          AI answers aren’t available on your plan right now. The passages below
          still match your search.
        </Text>
      </View>
    );
  }
  if (state.isError) {
    return (
      <Alert variant="destructive" icon={CircleAlertIcon}>
        <AlertDescription>
          Couldn’t get an answer. The passages below still match your search.
        </AlertDescription>
        <Button
          variant="outline"
          size="sm"
          className="mt-2 self-start"
          onPress={onRetry}
        >
          <Text>Try again</Text>
        </Button>
      </Alert>
    );
  }

  const conversation = (
    <Button
      variant="outline"
      size="sm"
      className="self-start bg-background"
      onPress={() =>
        router.navigate({ pathname: '/', params: { question: query } })
      }
    >
      <Icon as={MessageCircleIcon} className="size-4" />
      <Text>Ask as a conversation</Text>
    </Button>
  );
  const sources = answer?.citations.length ?? 0;
  const answered = status === 'DOC_ANSWER';

  return (
    <TextClassContext.Provider value="text-sm text-author-ai-fg">
      <View
        testID="ai-answer"
        accessibilityLabel="AI answer"
        accessibilityState={{ busy: state.isPending }}
        className="gap-3 rounded-lg border border-l-4 border-author-ai-border bg-author-ai-bg p-4"
      >
        <View className="flex-row flex-wrap items-center gap-2">
          <Badge>
            <Icon as={BotIcon} className="size-3 text-primary-foreground" />
            <Text>{answered ? 'AI answer' : 'AI'}</Text>
          </Badge>
          <Text className="text-xs font-medium">
            {answered
              ? `From ${sources} ${sources === 1 ? 'source' : 'sources'} in ${organization}’s documents`
              : 'SynapseDesk AI'}
          </Text>
        </View>
        {state.isPending ? (
          <View className="flex-row items-center gap-2">
            <ActivityIndicator size="small" />
            <Text className="text-sm">
              Writing an answer… This takes a few seconds.
            </Text>
          </View>
        ) : status === 'DOC_MISSING' ? (
          <>
            <Text className="text-sm">
              {`I couldn’t find this in ${organization}’s documents.`}
            </Text>
            <Footer icon={SearchXIcon}>
              Ask it as a conversation, and a person from the support team can
              take over.
            </Footer>
            {conversation}
          </>
        ) : status === 'REFUSED' ? (
          <>
            <Text className="text-sm">I can’t answer that here.</Text>
            <Footer icon={CircleAlertIcon}>
              Rephrase your search, or ask it as a conversation so a person can
              help.
            </Footer>
            {conversation}
          </>
        ) : (
          <View className="gap-3">
            <Markdown>{answer?.content ?? ''}</Markdown>
            {sources > 0 && <Citations citations={answer?.citations ?? []} />}
          </View>
        )}
      </View>
    </TextClassContext.Provider>
  );
}

function Footer({ icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <View className="flex-row items-start gap-2">
      <Icon as={icon} className="mt-0.5 size-3.5 text-author-ai-fg" />
      <Text className="flex-1 text-xs">{children}</Text>
    </View>
  );
}

/**
 * The articles, newest change first, filtered by title and paged. With none
 * at all, the organization has no documents yet, and the screen says so; with
 * an empty list, the card says so and offers no filter until there's
 * something to filter.
 */
function Articles({ organization }: { organization: string }) {
  const [typed, setTyped] = useState('');
  const searchTerm = useDebounced(typed.trim(), 300) || undefined;
  // A new filter starts again from page 1.
  const [paging, setPaging] = useState({ searchTerm, page: 1 });
  const page = paging.searchTerm === searchTerm ? paging.page : 1;
  const setPage = (next: number) => setPaging({ searchTerm, page: next });
  const list = useKnowledgeControllerListArticlesV1(
    {
      page,
      limit: ARTICLES_PAGE,
      sortBy: 'updatedAt',
      sortOrder: 'DESC',
      searchTerm,
    },
    { query: { placeholderData: keepPreviousData } },
  );
  const data = list.data?.data;
  const meta = data?.meta;

  if (data && meta?.totalItems === 0 && !searchTerm) {
    return (
      <Alert variant="info" icon={InfoIcon}>
        <AlertTitle>No documents yet</AlertTitle>
        <AlertDescription>
          {`${organization} hasn’t added documents yet, so searches won’t find anything. You can still ask a question, and a person will reply.`}
        </AlertDescription>
        <Button
          variant="outline"
          size="sm"
          className="mt-2 self-start"
          onPress={() => router.navigate('/')}
        >
          <Text>Ask a question</Text>
        </Button>
      </Alert>
    );
  }

  const filterable = typed !== '' || (data?.items.length ?? 0) > 0;
  const from = meta ? (meta.currentPage - 1) * meta.itemsPerPage + 1 : 0;
  const to = meta ? from + meta.itemCount - 1 : 0;
  return (
    <View className="overflow-hidden rounded-xl border border-border bg-card">
      <View className="gap-3 px-4 py-3">
        <Text role="heading" className="text-sm font-medium">
          Articles
        </Text>
        {filterable && (
          <View className="justify-center">
            <View className="absolute left-3 z-10">
              <Icon as={FilterIcon} className="size-4 text-muted-foreground" />
            </View>
            <TextInput
              testID="article-filter"
              accessibilityLabel="Filter by title"
              placeholder="Filter by title"
              value={typed}
              onChangeText={setTyped}
              textAlignVertical="center"
              className="py-0 h-9 rounded-md border border-input bg-background pl-9 pr-3 font-sans text-sm text-foreground placeholder:text-muted-foreground"
            />
          </View>
        )}
      </View>
      {list.isError && !data ? (
        <View className="gap-2 px-4 pb-4">
          <Text role="alert" className="text-sm text-destructive">
            Something went wrong on our side. Try again in a moment.
          </Text>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onPress={() => void list.refetch()}
          >
            <Text>Try again</Text>
          </Button>
        </View>
      ) : !data ? (
        <ActivityIndicator
          className="pb-4"
          accessibilityLabel="Loading articles"
        />
      ) : data.items.length === 0 ? (
        <Text className="px-4 pb-3 text-sm text-muted-foreground">
          No articles yet.
        </Text>
      ) : (
        <>
          {data.items.map((article) => (
            <ArticleRow key={article.id} article={article} />
          ))}
          {meta && (
            <View className="flex-row flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3">
              <Text className="text-sm text-muted-foreground">
                Showing {from}–{to} of {meta.totalItems}
              </Text>
              <View className="flex-row gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={meta.currentPage <= 1}
                  onPress={() => setPage(meta.currentPage - 1)}
                >
                  <Icon as={ChevronLeftIcon} className="size-4" />
                  <Text>Previous</Text>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={meta.currentPage >= meta.totalPages}
                  onPress={() => setPage(meta.currentPage + 1)}
                >
                  <Text>Next</Text>
                  <Icon as={ChevronRightIcon} className="size-4" />
                </Button>
              </View>
            </View>
          )}
        </>
      )}
    </View>
  );
}

function Empty({
  icon,
  title,
  description,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <View className="items-center gap-3 rounded-lg border border-dashed border-border px-6 py-12">
      <View className="size-10 items-center justify-center rounded-lg bg-muted">
        <Icon as={icon} className="size-5 text-muted-foreground" />
      </View>
      <Text role="heading" className="text-center font-medium">
        {title}
      </Text>
      <Text className="text-center text-sm text-muted-foreground">
        {description}
      </Text>
      {children}
    </View>
  );
}
