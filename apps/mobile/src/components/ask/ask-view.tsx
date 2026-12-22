import {
  chatControllerStartV1,
  useKnowledgeControllerListArticlesV1,
  useTicketsControllerListV1,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { randomUUID } from 'expo-crypto';
import { router, useLocalSearchParams } from 'expo-router';
import {
  ArrowRightIcon,
  CircleAlertIcon,
  InfoIcon,
  MessageCircleIcon,
  SendIcon,
  TriangleAlertIcon,
} from 'lucide-react-native';
import {
  type ComponentRef,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { AccessibilityInfo, Pressable, TextInput, View } from 'react-native';
import {
  AttachButton,
  AttachmentList,
  FULL_HINT,
  useAttachPicker,
} from '@/components/attachments';
import {
  DictationAlertView,
  MicButton,
  VoiceBar,
} from '@/components/dictation';
import { ArticleRow } from '@/components/knowledge/article-row';
import { StatusBadge, SourceLabel } from '@/components/tickets/badges';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import {
  leaveOpeningSkipped,
  presignOpening,
  useAttachments,
} from '@/lib/attachments';
import { useAuth } from '@/lib/auth';
import {
  isAgent,
  minutesFrom,
  questionIds,
  relativeTime,
  sendQuestion,
  titleFrom,
} from '@synapsedesk/client-logic';
import { offerAfterQuestion } from '@/lib/push-offer';
import {
  MAX_MESSAGE_CONTENT_LENGTH,
  TranscriptionSurface,
} from '@synapsedesk/contracts';
import { useDictation } from '@/lib/use-dictation';
import { cn } from '@/lib/utils';

type Failure =
  | { kind: 'failed' }
  | { kind: 'busy'; minutes: number }
  /** No answer through every retry: it may arrive in My requests. */
  | { kind: 'pending' };

/**
 * Ask: one question, sent as a new conversation (`POST /chat/conversations`)
 * under a title derived from it, with any files attached, then the
 * conversation's thread. Below the box, the person's latest requests and
 * the newest articles. Knowledge's "Ask as a conversation" opens it with its
 * question in the box (`question`).
 */
export function AskView() {
  const auth = useAuth();
  const me = auth.state.status === 'signed-in' ? auth.state.me : null;
  const warning = auth.state.status === 'signed-in' ? auth.state.warning : null;
  const agent = isAgent(me?.permissionCodes ?? []);
  const organization = me?.organizationName ?? 'your organization';
  const queryClient = useQueryClient();
  const [question, setQuestion] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const box = useRef<ComponentRef<typeof TextInput>>(null);
  // One id per question, kept while its text and files stay the same, so a
  // retry (the person's, or `sendQuestion`'s own) never makes a second one.
  // expo-crypto's: Hermes has no global `crypto`.
  const ids = useRef(questionIds(() => randomUUID()));
  const files = useAttachments(presignOpening);
  const attach = useAttachPicker(files);
  const title = titleFrom(question);
  const write = (text: string) => {
    setQuestion(text);
    if (titleFrom(text)) setTooShort(false);
  };
  const dictation = useDictation({
    surface: TranscriptionSurface.ASK,
    box,
    value: question,
    setValue: write,
    locked: busy,
  });

  // A question handed over from Knowledge, taken once into the box.
  const handed = useLocalSearchParams<{ question?: string }>().question;
  const [taken, setTaken] = useState<string | undefined>();
  if (handed && handed !== taken) {
    setTaken(handed);
    setQuestion(handed);
  }
  // Cleared with the parameter, so the same question can be handed again.
  if (!handed && taken) setTaken(undefined);
  useEffect(() => {
    if (handed) router.setParams({ question: undefined });
  }, [handed]);

  const articles = useKnowledgeControllerListArticlesV1({
    page: 1,
    limit: 3,
    sortBy: 'updatedAt',
    sortOrder: 'DESC',
  });
  const noDocuments = articles.data?.data?.meta.totalItems === 0;

  const submit = async () => {
    if (busy || files.uploading) return;
    if (!title) {
      setTooShort(true);
      box.current?.focus();
      return;
    }
    setBusy(true);
    setFailure(null);
    const body = {
      title,
      message: question.trim(),
      attachments: files.ready,
      clientRequestId: ids.current.for(
        question,
        files.ready.map((file) => file.objectPath),
      ),
    };
    const outcome = await sendQuestion(() => chatControllerStartV1(body));
    const started = outcome.kind === 'sent' ? outcome.value.data : undefined;
    if (started) {
      leaveOpeningSkipped(started.id, started.skippedAttachments);
      void queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] });
      setQuestion('');
      files.clear();
      attach.clearCameraOff();
      dictation.cancel();
      setBusy(false);
      router.push(`/tickets/${started.id}`);
      // A reply is what they're waiting for now: the thread offers
      // notifications, before Android's own prompt.
      offerAfterQuestion();
      return;
    }
    setFailure(
      outcome.kind === 'busy'
        ? {
            kind: 'busy',
            minutes: minutesFrom(outcome.retryAfterSeconds ?? 60),
          }
        : outcome.kind === 'pending'
          ? { kind: 'pending' }
          : { kind: 'failed' },
    );
    if (outcome.kind === 'pending') {
      AccessibilityInfo.announceForAccessibility(
        'Your question is still being sent',
      );
    }
    setBusy(false);
  };

  return (
    <View className="gap-6 px-4 py-6">
      <View className="gap-2">
        <Text role="heading" className="text-3xl font-semibold tracking-tight">
          Ask a question
        </Text>
        <Text className="text-sm text-muted-foreground">
          {agent
            ? `Answers come from ${organization}’s documents. Your question becomes a ticket in My requests, with you as the requester.`
            : `Answers come from ${organization}’s documents, with the sources they used. If the documents don’t cover it, a person from the support team takes over.`}
        </Text>
      </View>

      {warning && (
        <Alert variant="warning" icon={TriangleAlertIcon}>
          <AlertTitle>Few backup codes left</AlertTitle>
          <AlertDescription>{warning}</AlertDescription>
        </Alert>
      )}

      {failure?.kind === 'pending' && (
        <Alert variant="info" icon={InfoIcon}>
          <AlertTitle>Your question is still being sent</AlertTitle>
          <AlertDescription>
            It will appear in{' '}
            <Text
              role="link"
              className="text-primary underline"
              onPress={() => router.navigate('/requests')}
            >
              My requests
            </Text>
            , with its answer. There’s no need to ask it again.
          </AlertDescription>
        </Alert>
      )}
      {failure && failure.kind !== 'pending' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          {failure.kind === 'busy' ? (
            <>
              <AlertTitle>Too many questions</AlertTitle>
              <AlertDescription>
                {`You’ve asked several questions in a short time. Try again in ${failure.minutes} ${failure.minutes === 1 ? 'minute' : 'minutes'}.`}
              </AlertDescription>
            </>
          ) : (
            <>
              <AlertTitle>Couldn’t send your question</AlertTitle>
              <AlertDescription>
                Something went wrong on our side. Your question is still here;
                try again.
              </AlertDescription>
            </>
          )}
        </Alert>
      )}

      <View className="gap-2">
        {attach.cameraOff}
        <DictationAlertView dictation={dictation} className="mb-2" />
        <View
          className={cn(
            'gap-3 rounded-xl border border-border bg-card p-4',
            tooShort && 'border-destructive',
          )}
        >
          <TextInput
            ref={box}
            testID="question"
            accessibilityLabel="Your question"
            aria-invalid={tooShort || undefined}
            placeholder="Ask a question…"
            multiline
            maxLength={MAX_MESSAGE_CONTENT_LENGTH}
            editable={!busy && !dictation.active}
            {...dictation.input}
            value={question}
            onChangeText={write}
            textAlignVertical="top"
            className={cn(
              'min-h-24 font-sans text-base text-foreground placeholder:text-muted-foreground',
              dictation.active && 'text-muted-foreground',
            )}
          />
          <AttachmentList files={files} />
          {dictation.active ? (
            <VoiceBar dictation={dictation} />
          ) : (
            <View className="flex-row items-center gap-3">
              <AttachButton
                full={files.full}
                disabled={busy}
                onPress={attach.open}
              />
              {files.full && (
                <Text className="flex-1 text-xs text-muted-foreground">
                  {FULL_HINT}
                </Text>
              )}
              <View className="ml-auto flex-row gap-2">
                <MicButton dictation={dictation} />
                <Button
                  testID="ask"
                  disabled={busy || !question.trim() || files.uploading}
                  accessibilityState={{
                    busy,
                    disabled: busy || !question.trim() || files.uploading,
                  }}
                  onPress={() => void submit()}
                >
                  <Icon as={SendIcon} className="size-4" />
                  <Text>{busy ? 'Sending…' : 'Ask'}</Text>
                </Button>
              </View>
            </View>
          )}
          {attach.sheet}
        </View>
        {tooShort && (
          <Text role="alert" className="text-sm text-destructive">
            Ask a little more so we can help.
          </Text>
        )}
        {title && !tooShort && (
          <Text className="text-sm text-muted-foreground">
            {`It’ll be saved as “${title}” in My requests.`}
          </Text>
        )}
      </View>

      {noDocuments && (
        <Alert variant="info" icon={InfoIcon}>
          <AlertTitle>Answers may be limited for now</AlertTitle>
          <AlertDescription>
            {`${organization} hasn’t added documents yet. You can still ask; a person from the support team will reply.`}
          </AlertDescription>
        </Alert>
      )}

      {me && (
        <LatestRequests
          authorId={me.user.id}
          agent={agent}
          organization={organization}
          hideWhenEmpty={noDocuments}
        />
      )}

      {articles.data?.data && (
        <ListCard
          title="From the knowledge base"
          action={
            noDocuments ? undefined : (
              <Pressable
                role="link"
                className="flex-row items-center gap-1.5"
                onPress={() => router.navigate('/knowledge')}
              >
                <Text className="text-sm text-primary">Browse articles</Text>
                <Icon as={ArrowRightIcon} className="size-4 text-primary" />
              </Pressable>
            )
          }
        >
          {articles.data.data.items.length === 0 ? (
            <Text className="border-t border-border px-4 py-3 text-sm text-muted-foreground">
              No articles yet.
            </Text>
          ) : (
            articles.data.data.items.map((article) => (
              <ArticleRow key={article.id} article={article} />
            ))
          )}
        </ListCard>
      )}
    </View>
  );
}

/**
 * The person's newest tickets, whatever their source. Before any, the
 * first-time note.
 */
function LatestRequests({
  authorId,
  agent,
  organization,
  hideWhenEmpty,
}: {
  authorId: string;
  agent: boolean;
  organization: string;
  hideWhenEmpty: boolean;
}) {
  const list = useTicketsControllerListV1({
    authorId,
    page: 1,
    limit: 3,
    sortBy: 'updatedAt',
    sortOrder: 'DESC',
  });
  const items = list.data?.data?.items;
  if (!items) return null;
  if (items.length === 0) {
    if (agent || hideWhenEmpty) return null;
    return (
      <View className="items-center gap-2 rounded-xl border border-dashed border-border px-6 py-10">
        <View className="size-10 items-center justify-center rounded-lg bg-muted">
          <Icon
            as={MessageCircleIcon}
            className="size-5 text-muted-foreground"
          />
        </View>
        <Text className="text-center font-medium">
          Your questions and requests will appear here
        </Text>
        <Text className="text-center text-sm text-muted-foreground">
          {`Ask anything about working at ${organization}. You can follow the answer and any replies in My requests.`}
        </Text>
      </View>
    );
  }
  return (
    <ListCard
      title={agent ? 'Your latest questions' : 'Your latest requests'}
      action={
        agent ? undefined : (
          <Pressable
            role="link"
            className="flex-row items-center gap-1.5"
            onPress={() => router.navigate('/requests')}
          >
            <Text className="text-sm text-primary">All requests</Text>
            <Icon as={ArrowRightIcon} className="size-4 text-primary" />
          </Pressable>
        )
      }
    >
      {items.map((ticket) => (
        <RequestRow key={ticket.id} ticket={ticket} />
      ))}
    </ListCard>
  );
}

function RequestRow({ ticket }: { ticket: TicketResponseDto }) {
  const unread = ticket.unreadCount;
  return (
    <Pressable
      role="link"
      accessibilityLabel={`${ticket.title}${
        unread
          ? `, ${unread} unread ${unread === 1 ? 'message' : 'messages'}`
          : ''
      }`}
      onPress={() => router.push(`/tickets/${ticket.id}`)}
      className="flex-row items-center gap-3 border-t border-border px-4 py-3 active:bg-accent"
    >
      <View className="min-w-0 flex-1 gap-1">
        <Text className="text-sm font-medium">{ticket.title}</Text>
        <View className="flex-row flex-wrap items-center gap-x-2">
          <Text className="font-mono text-xs text-muted-foreground">
            #{ticket.ticketNumber}
          </Text>
          <SourceLabel source={ticket.source} className="text-xs" />
          <Text className="text-xs text-muted-foreground">
            · Updated{' '}
            {relativeTime(ticket.updatedAt).replace(/^[A-Z]/, (first) =>
              first.toLowerCase(),
            )}
          </Text>
        </View>
      </View>
      {unread > 0 && <UnreadCount count={unread} />}
      <StatusBadge status={ticket.status} />
    </Pressable>
  );
}

/** The unread messages on a request, as a filled circle. */
export function UnreadCount({ count }: { count: number }) {
  return (
    <View className="size-5 items-center justify-center rounded-full bg-primary">
      <Text className="text-xs font-medium text-primary-foreground">
        {count}
      </Text>
    </View>
  );
}

/** A flat card: its title, an optional action at the header's end, and rows. */
function ListCard({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View className="overflow-hidden rounded-xl border border-border bg-card">
      <View className="min-h-13 flex-row items-center gap-3 px-4 py-2">
        <Text role="heading" className="text-sm font-medium">
          {title}
        </Text>
        {action && <View className="ml-auto">{action}</View>}
      </View>
      {children}
    </View>
  );
}
