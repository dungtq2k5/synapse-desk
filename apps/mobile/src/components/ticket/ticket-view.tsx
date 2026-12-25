import {
  ApiError,
  messagesControllerPresignNewAttachmentV1,
  ticketsControllerEscalateV1,
  useMessagesControllerListV1,
  useTicketsControllerGetV1,
  useTicketsControllerListStatusChangesV1,
  type AttachmentResponseDto,
  type MessageResponseDto,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
import { router } from 'expo-router';
import {
  ChevronDownIcon,
  CircleAlertIcon,
  UsersIcon,
} from 'lucide-react-native';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  View,
} from 'react-native';
import {
  KeyboardAwareScrollView,
  type KeyboardAwareScrollViewRef,
} from 'react-native-keyboard-controller';
import {
  Alert,
  AlertDescription,
  AlertText,
  AlertTitle,
} from '@/components/ui/alert';
import { AppHeader } from '@/components/shell/app-header';
import { PriorityBadge, StatusBadge } from '@/components/tickets/badges';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useOpeningSkipped, type Presign } from '@/lib/attachments';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';
import { Sheet } from '@/components/ui/sheet';
import {
  absoluteTime,
  ANSWER_FOOTER,
  answerComing,
  awaitsAnswer,
  BEFORE_ESCALATION,
  buildThread,
  isAgent,
  lastNonAnswerId,
  OPENING_ANSWER_MS,
  readUntilAnswered,
  settleAnswers,
  THREAD_PAGE,
  type LiveAnswer,
  type Perspective,
  type Skipped,
} from '@synapsedesk/client-logic';
import { Composer } from './composer';
import {
  AiMessage,
  AnsweringEntry,
  LiveAnswerEntry,
  NoticeEntry,
  PendingEntry,
  PersonEntry,
} from './entries';
import {
  AiFeedback,
  DeleteFileSheet,
  EditButton,
  Editor,
  useBefore,
  useDeleteFile,
} from './message-tools';
import { PushOfferCard } from './push-offer-card';
import { useLiveTicket } from './use-live-ticket';

const REQUESTS = { label: 'My requests', href: '/requests' } as const;

/** One request: its header, the live thread and the reply box. */
export function TicketView({ ticketId }: { ticketId: string }) {
  const ticket = useTicketsControllerGetV1(ticketId);
  const data = ticket.data?.data;

  if (ticket.isError) {
    const gone =
      ticket.error instanceof ApiError &&
      [400, 403, 404].includes(ticket.error.status);
    if (gone) return <TicketNotFound />;
  }

  return (
    <View className="flex-1">
      <AppHeader trail={REQUESTS} page={data ? `#${data.ticketNumber}` : '…'} />
      {data ? (
        <Loaded ticket={data} />
      ) : ticket.isError ? (
        <View className="gap-3 p-4">
          <Alert variant="destructive" icon={CircleAlertIcon}>
            <AlertTitle>Couldn’t load this request</AlertTitle>
            <AlertDescription>
              Check your connection and try again.
            </AlertDescription>
          </Alert>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            onPress={() => void ticket.refetch()}
          >
            <Text>Try again</Text>
          </Button>
        </View>
      ) : (
        <ActivityIndicator
          className="p-6"
          accessibilityLabel="Loading conversation"
        />
      )}
    </View>
  );
}

/** Where the reply box stands among the thread's scrolled views: the last. */
const REPLY_AREA = 1;

function Loaded({ ticket }: { ticket: TicketResponseDto }) {
  const auth = useAuth();
  const me = auth.state.status === 'signed-in' ? auth.state.me : null;
  const viewerId = me?.user.id ?? null;
  const agent = isAgent(me?.permissionCodes ?? []);
  const requester = viewerId !== null && ticket.authorId === viewerId;
  // ticket-service's posting rule: the author or the current assignee, never
  // on a closed ticket. Saying so beats a composer whose send fails.
  const holder = viewerId !== null && ticket.currentAssigneeId === viewerId;
  const closed = ticket.status === 'CLOSED';
  const deleted = Boolean(ticket.deletedAt);
  const open = BEFORE_ESCALATION.has(ticket.status);
  const perspective: Perspective = agent
    ? 'agent'
    : open
      ? 'requester'
      : 'requester-escalated';

  const messages = useMessagesControllerListV1(ticket.id, THREAD_PAGE);
  const history = useTicketsControllerListStatusChangesV1(ticket.id);
  const live = useLiveTicket(ticket.id, { invokeAi: requester && open });

  // A reply that asked the assistant over REST, or an answer whose connection
  // dropped: nothing streams here and no socket says the answer is stored, so
  // the thread is read again until it is.
  const { pending, refetch } = live;
  const items = messages.data?.data?.items;
  const { dataUpdatedAt } = messages;
  const answers = useMemo(
    () =>
      settleAnswers({
        answers: live.answers,
        messages: items ?? [],
        readAt: dataUpdatedAt,
      }),
    [live.answers, items, dataUpdatedAt],
  );
  const interrupted = answers.some(({ state }) => state === 'interrupted');
  useCutOffHeard({ live: live.answers, answers, items, perspective });
  useEffect(() => {
    const waits = () =>
      interrupted ||
      pending.some((send) =>
        awaitsAnswer({
          send,
          status: ticket.status,
          messages: items ?? [],
          now: Date.now(),
        }),
      );
    return readUntilAnswered(waits, () =>
      refetch({ messages: true, ticket: true }),
    );
  }, [interrupted, pending, items, ticket.status, refetch]);
  const presignReply = useCallback<Presign>(
    async (file) =>
      (await messagesControllerPresignNewAttachmentV1(ticket.id, file)).data,
    [ticket.id],
  );

  const entries = useMemo(
    () =>
      buildThread({
        ticket,
        messages: [...(messages.data?.data?.items ?? [])].reverse(),
        history: history.data?.data ?? [],
        viewerId,
        pending: live.pending,
        answers,
        notices: live.notices,
      }),
    [
      ticket,
      messages.data,
      history.data,
      viewerId,
      live.pending,
      answers,
      live.notices,
    ],
  );

  // Names for the typing line, from everyone the thread already names.
  const names = useMemo(() => {
    const known = new Map<string, string>();
    if (ticket.author) known.set(ticket.authorId, ticket.author.fullName);
    if (ticket.assignee)
      known.set(ticket.assignee.id, ticket.assignee.fullName);
    for (const message of messages.data?.data?.items ?? []) {
      if (message.sender) known.set(message.sender.id, message.sender.fullName);
    }
    return known;
  }, [ticket, messages.data]);

  const [asking, setAsking] = useState(false);
  const [askFailed, setAskFailed] = useState(false);
  const askAPerson = async () => {
    setAsking(true);
    setAskFailed(false);
    try {
      await ticketsControllerEscalateV1(ticket.id, {});
      live.refetch({ ticket: true });
    } catch {
      setAskFailed(true);
    } finally {
      setAsking(false);
    }
  };

  const answering = useOpeningAnswer(
    requester &&
      open &&
      ticket.source === 'CHAT' &&
      messages.data?.data?.items.length === 0 &&
      live.answers.length === 0,
    ticket.createdAt,
    refetch,
  );
  const offerFor =
    requester && open && !answerComing(answers)
      ? lastNonAnswerId(entries)
      : null;
  const askButton = (
    <View className="gap-1">
      <Button
        variant="outline"
        size="sm"
        className="self-start"
        disabled={asking}
        accessibilityState={{ busy: asking, disabled: asking }}
        onPress={() => void askAPerson()}
      >
        {asking ? (
          <ActivityIndicator size="small" />
        ) : (
          <Icon as={UsersIcon} className="size-4" />
        )}
        <Text>{asking ? 'Asking…' : 'Ask a person'}</Text>
      </Button>
      {askFailed && (
        <AlertText className="text-xs">
          Couldn’t reach the support team. Try again in a moment.
        </AlertText>
      )}
    </View>
  );

  const typers = live.typingUserIds
    .filter((id) => id !== viewerId)
    .map((id) => names.get(id) ?? 'Someone');

  // New entries scroll into view when the reader is at the bottom;
  // otherwise a pill counts them, as the web's.
  const scroll = useRef<KeyboardAwareScrollViewRef>(null);
  const [atEnd, setAtEnd] = useState(true);
  const last = useRef({ y: 0, height: 0 });
  const seen = useRef(entries.length);
  const [unseen, setUnseen] = useState(0);
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const end =
      contentOffset.y + layoutMeasurement.height >= contentSize.height - 48;
    if (end) {
      setAtEnd(true);
      setUnseen(0);
    } else if (contentOffset.y < last.current.y) {
      // Moved up: by the reader, who leaves the end, unless the thread got
      // shorter. Android then moves it up twice, to the new end and by what the
      // held reply box moved. Short of the end and not moved up, the thread
      // grew or the view shrank, and the scroll hasn't caught up.
      if (contentSize.height === last.current.height) setAtEnd(false);
      else if (atEnd) scroll.current?.scrollToEnd({ animated: false });
    }
    last.current = { y: contentOffset.y, height: contentSize.height };
  };
  useEffect(() => {
    const added = entries.length - seen.current;
    seen.current = entries.length;
    if (added > 0 && !atEnd) setUnseen((count) => count + added);
  }, [entries.length, atEnd]);
  const [details, setDetails] = useState(false);

  return (
    <View className="flex-1">
      <KeyboardAwareScrollView
        testID="thread"
        ref={scroll}
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        bottomOffset={24}
        onScroll={onScroll}
        scrollEventThrottle={100}
        // At the end, an entry above the reply box moves the thread up and not
        // the box. Off screen until a scroll caught up, it lost TalkBack's focus.
        maintainVisibleContentPosition={
          atEnd ? { minIndexForVisible: REPLY_AREA } : undefined
        }
        // A smaller view, as the "Live updates paused" banner leaves, is still
        // read from the end.
        onLayout={() => {
          if (atEnd) scroll.current?.scrollToEnd({ animated: false });
        }}
        onContentSizeChange={() => {
          if (atEnd) scroll.current?.scrollToEnd({ animated: true });
        }}
      >
        <View className="gap-4 p-4 pb-0">
          <View className="gap-2">
            <Text
              role="heading"
              testID="ticket-title"
              className="text-2xl font-semibold tracking-tight"
            >
              {ticket.title}
            </Text>
            <View className="flex-row flex-wrap items-center gap-2">
              <StatusBadge status={ticket.status} />
              <PriorityBadge priority={ticket.priority} />
            </View>
            <Button
              testID="ticket-details"
              variant="outline"
              size="sm"
              className="self-start"
              onPress={() => setDetails(true)}
            >
              <Text>Details</Text>
              <Icon as={ChevronDownIcon} className="size-4" />
            </Button>
          </View>

          <View
            accessibilityLabel="Conversation"
            accessibilityLiveRegion="polite"
            className="gap-3"
          >
            {entries.map((entry) => {
              switch (entry.kind) {
                case 'description':
                  return (
                    <Description
                      key={entry.id}
                      ticket={ticket}
                      mine={entry.mine}
                    />
                  );
                case 'message': {
                  const message = entry.message;
                  return message.isAiGenerated ? (
                    <AiMessage
                      key={entry.id}
                      message={message}
                      perspective={perspective}
                      askAPerson={offerFor === entry.id ? askButton : undefined}
                      skipped={live.skipped[message.id]}
                      feedback={
                        !entry.isNotice && (
                          <AiFeedback
                            messageId={message.id}
                            cited={(message.citations ?? []).length > 0}
                          />
                        )
                      }
                    />
                  ) : (
                    <ThreadMessage
                      key={entry.id}
                      ticket={ticket}
                      message={message}
                      mine={entry.mine}
                      skipped={live.skipped[message.id]}
                    />
                  );
                }
                case 'pending':
                  return (
                    <PendingEntry
                      key={entry.id}
                      pending={entry.pending}
                      onRetry={() => live.retry(entry.pending.clientMessageId)}
                      skipped={
                        entry.pending.messageId
                          ? live.skipped[entry.pending.messageId]
                          : undefined
                      }
                    />
                  );
                case 'answer':
                  return (
                    <LiveAnswerEntry
                      key={entry.id}
                      answer={entry.answer}
                      perspective={perspective}
                      onStop={() => live.stop(entry.answer.streamId)}
                      askAPerson={offerFor === entry.id ? askButton : undefined}
                      skipped={live.skipped[entry.answer.streamId]}
                    />
                  );
                case 'notice':
                  return (
                    <NoticeEntry
                      key={entry.id}
                      notice={entry.notice}
                      perspective={perspective}
                    />
                  );
              }
            })}
            {answering === 'waiting' && (
              <AnsweringEntry at={ticket.createdAt} />
            )}
            {answering === 'timed-out' && (
              // No answer and no word of one: none was ever started, so it says
              // the assistant couldn't be reached, with the person on offer.
              <LiveAnswerEntry
                answer={{
                  streamId: 'opening',
                  text: '',
                  startedAt: ticket.createdAt,
                  state: 'unreached',
                }}
                perspective={perspective}
                onStop={() => undefined}
                askAPerson={askButton}
              />
            )}
            {messages.isPending && (
              <ActivityIndicator accessibilityLabel="Loading conversation" />
            )}
          </View>

          {typers.length > 0 && (
            <Text className="text-sm text-muted-foreground">
              {typers.join(', ')} {typers.length === 1 ? 'is' : 'are'} typing…
            </Text>
          )}
        </View>

        <View testID="reply-area" collapsable={false} className="gap-4 p-4">
          {deleted || closed || !(requester || holder) ? (
            <Text className="rounded-lg border border-border bg-muted p-3 text-sm text-muted-foreground">
              {deleted
                ? 'This ticket is deleted.'
                : closed
                  ? 'This ticket is closed.'
                  : 'Only the assignee can reply or add notes.'}
            </Text>
          ) : (
            <>
              {requester && <PushOfferCard />}
              <Composer
                onSend={live.send}
                onTyping={live.signalTyping}
                presign={presignReply}
              />
            </>
          )}
        </View>
      </KeyboardAwareScrollView>
      {unseen > 0 && (
        <Button
          testID="new-messages"
          variant="secondary"
          size="sm"
          className="absolute bottom-4 self-center rounded-full shadow-md"
          onPress={() => {
            scroll.current?.scrollToEnd({ animated: true });
            setUnseen(0);
          }}
        >
          <Icon as={ChevronDownIcon} className="size-4" />
          <Text>
            {unseen} new {unseen === 1 ? 'message' : 'messages'}
          </Text>
        </Button>
      )}
      <Sheet
        title={`Ticket #${ticket.ticketNumber}`}
        open={details}
        onClose={() => setDetails(false)}
        closable
      >
        <Details ticket={ticket} />
      </Sheet>
    </View>
  );
}

const when = (at: string | null) => (at ? absoluteTime(at) : '—');

/**
 * The ticket's details, as the web gives a requester them: status, priority,
 * who has it and in which department, and when it was created, last updated,
 * escalated and resolved ("—" when it hasn't been).
 */
export function Details({ ticket }: { ticket: TicketResponseDto }) {
  const rows: [string, ReactNode][] = [
    ['Status', <StatusBadge key="s" status={ticket.status} />],
    ['Priority', <PriorityBadge key="p" priority={ticket.priority} />],
    [
      'Assignee',
      !ticket.currentAssigneeId ? (
        <Text className="text-sm text-muted-foreground">Unassigned</Text>
      ) : (
        <Text
          className={cn('text-sm', !ticket.assignee && 'text-muted-foreground')}
        >
          {ticket.assignee?.fullName ?? 'Unknown user'}
        </Text>
      ),
    ],
    [
      'Department',
      !ticket.currentDepartmentId ? (
        '—'
      ) : ticket.department?.name ? (
        ticket.department.name
      ) : (
        <Text className="text-sm text-muted-foreground">
          Unknown department
        </Text>
      ),
    ],
    ['Created', when(ticket.createdAt)],
    ['Updated', when(ticket.updatedAt)],
    ['Escalated', when(ticket.escalatedAt)],
    ['Resolved', when(ticket.resolvedAt)],
  ];
  return (
    <View className="w-full gap-3 px-4 py-2">
      {rows.map(([term, value]) => (
        <View
          key={term}
          accessible
          accessibilityLabel={
            typeof value === 'string' ? `${term}: ${value}` : undefined
          }
          className="flex-row items-center gap-4"
        >
          <Text className="w-24 text-sm text-muted-foreground">{term}</Text>
          <View className="min-w-0 flex-1 items-start">
            {typeof value === 'string' ? (
              <Text className="text-sm text-popover-foreground">{value}</Text>
            ) : (
              value
            )}
          </View>
        </View>
      ))}
    </View>
  );
}

/**
 * A person's stored message, with Edit on the viewer's own while the
 * server's `editableUntil` is ahead; Edit swaps the text for the editor.
 */
function ThreadMessage({
  ticket,
  message,
  mine,
  skipped,
}: {
  ticket: TicketResponseDto;
  message: MessageResponseDto;
  mine: boolean;
  skipped?: Skipped;
}) {
  const editable = useBefore(message.editableUntil);
  const redacted = Boolean(message.redactedAt);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState<AttachmentResponseDto | null>(null);
  const deleteFile = useDeleteFile(`/api/v1/tickets/${ticket.id}/messages`);
  const fromRequester = message.senderId === ticket.authorId;
  return (
    <>
      <PersonEntry
        mine={mine}
        name={message.sender?.fullName ?? null}
        unknown={Boolean(message.senderId) && !message.sender}
        role={fromRequester ? 'Requester' : 'Support agent'}
        at={message.createdAt}
        editedAt={message.editedAt}
        note={message.isInternalNote}
        removed={redacted}
        attachments={message.attachments}
        skipped={skipped}
        // Its sender while they may still edit it, as the server allows.
        onDeleteAttachment={editable ? setDeleting : undefined}
        markdown={!fromRequester}
        actions={
          editable && !redacted && !editing ? (
            <EditButton onPress={() => setEditing(true)} />
          ) : undefined
        }
        editor={
          editing ? (
            <Editor
              ticketId={ticket.id}
              message={message}
              onDone={() => setEditing(false)}
              onCancel={() => setEditing(false)}
            />
          ) : undefined
        }
      >
        {message.content}
      </PersonEntry>
      <DeleteFileSheet
        attachment={deleting}
        onClose={() => setDeleting(null)}
        onConfirm={deleteFile}
      />
    </>
  );
}

/**
 * The ticket's description, with the files its create couldn't attach, and
 * Delete on its files while the server's own window for its author is open.
 */
function Description({
  ticket,
  mine,
}: {
  ticket: TicketResponseDto;
  mine: boolean;
}) {
  const skipped = useOpeningSkipped(ticket.id);
  const deletable = useBefore(ticket.openingFilesDeletableUntil);
  const [deleting, setDeleting] = useState<AttachmentResponseDto | null>(null);
  const deleteFile = useDeleteFile(`/api/v1/tickets/${ticket.id}`);
  return (
    <>
      <PersonEntry
        mine={mine}
        name={ticket.author?.fullName ?? null}
        unknown={!ticket.author}
        role="Requester"
        at={ticket.createdAt}
        attachments={ticket.attachments}
        skipped={{ by: 'send', names: skipped }}
        onDeleteAttachment={deletable ? setDeleting : undefined}
      >
        {ticket.description}
      </PersonEntry>
      <DeleteFileSheet
        attachment={deleting}
        onClose={() => setDeleting(null)}
        onConfirm={deleteFile}
      />
    </>
  );
}

/**
 * Tells a screen reader what becomes of the last answer cut off here, each step
 * once: that it's still coming, then that it came, that a person has the
 * question, or that it stopped. TalkBack doesn't read the thread's live region
 * when an entry in it changes.
 *
 * @param live the answers as this screen saw them; `answers`, settled by what
 *   the thread holds: one that is only in `live` was stored since.
 */
function useCutOffHeard({
  live,
  answers,
  items = [],
  perspective,
}: {
  live: LiveAnswer[];
  answers: LiveAnswer[];
  /** The stored messages, newest first. */
  items?: MessageResponseDto[];
  perspective: Perspective;
}) {
  const cutOff = live.findLast(({ state }) => state === 'interrupted');
  const now = answers.find(({ streamId }) => streamId === cutOff?.streamId);
  const stored = items.find((message) => message.isAiGenerated);
  let words: string | undefined;
  if (now) {
    words =
      ANSWER_FOOTER[now.state === 'failed' ? 'failed' : 'interrupted'][
        perspective
      ];
  } else if (cutOff) {
    // No status, no answer: the notice that a person has the question.
    words = stored?.answerStatus ? 'The assistant answered.' : stored?.content;
  }
  // By step, not by words: they change once a person has the ticket.
  const step = `${cutOff?.streamId} ${now?.state ?? 'stored'}`;
  const said = useRef('');
  useEffect(() => {
    if (!words || said.current === step) return;
    said.current = step;
    AccessibilityInfo.announceForAccessibility(words);
  }, [step, words]);
}

/**
 * Where a new conversation's first answer stands, while the requester's own
 * chat is still before a person and the thread is still empty: `waiting`, or
 * `timed-out` once the wait is over with no answer and no word of one. `null`
 * otherwise.
 *
 * While it waits, the thread and the ticket are read again: with no socket,
 * nothing else says the answer is stored.
 */
function useOpeningAnswer(
  waiting: boolean,
  createdAt: string,
  refetch: ReturnType<typeof useLiveTicket>['refetch'],
): 'waiting' | 'timed-out' | null {
  const [expired, setExpired] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(
      () => setExpired(createdAt),
      Math.max(0, Date.parse(createdAt) + OPENING_ANSWER_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [waiting, createdAt]);
  useEffect(
    () =>
      readUntilAnswered(
        () => waiting && Date.now() < Date.parse(createdAt) + OPENING_ANSWER_MS,
        () => refetch({ messages: true, ticket: true }),
      ),
    [waiting, createdAt, refetch],
  );
  if (!waiting) return null;
  return expired === createdAt ? 'timed-out' : 'waiting';
}

/** A request that doesn't exist, or isn't the viewer's to see: one answer for both. */
function TicketNotFound() {
  return (
    <View className="flex-1">
      <AppHeader trail={REQUESTS} page="Not found" />
      <View className="m-4 items-center gap-3 rounded-lg border border-dashed border-border px-6 py-16">
        <Text role="heading" className="text-lg font-semibold">
          We can’t find that ticket
        </Text>
        <Text className="text-center text-sm text-muted-foreground">
          It may have been deleted, or you may not have access to it.
        </Text>
        <Button
          variant="outline"
          size="sm"
          onPress={() => router.navigate('/requests')}
        >
          <Text>Back to my requests</Text>
        </Button>
      </View>
    </View>
  );
}
