import type {
  MessageResponseDto,
  TicketResponseDto,
  TicketStatusChangeResponseDto,
} from '@synapsedesk/api-client';
import { AT_CAP_REASON, INTERRUPTED_ANSWER_MS } from '@synapsedesk/contracts';
import type { Perspective } from './answer-footer';
import { ANSWER_REFETCH_MS, OPENING_ANSWER_MS } from './realtime';
import { BEFORE_ESCALATION } from './tickets';

/** A reply of mine, sent from this tab and not yet in the stored thread. */
export type PendingSend = {
  clientMessageId: string;
  content: string;
  isInternalNote: boolean;
  createdAt: string;
  state: 'sending' | 'failed';
  /** Set once the server acknowledged it: the stored message's id. */
  messageId?: string;
  /** Uploaded files to bind, and the AI draft it started from; sent again on a retry. */
  attachments?: { objectPath: string; fileName: string }[];
  generatedFromId?: string | null;
  /** It asked the assistant over REST, so no answer streams to this client. */
  unstreamed?: boolean;
};

/**
 * Where an AI answer this tab asked for stands. Client-only: the server stores
 * an answer's conclusion as an `AnswerStatus`, never these.
 */
export type LiveAnswerState =
  'streaming' | 'interrupted' | 'failed' | 'stopped' | 'done' | 'unreached';

/**
 * Whether a reply that asked the assistant without a socket still waits for
 * its answer. While one does, the client reads again
 * ({@link readUntilAnswered}): nothing else tells it the answer is stored.
 *
 * The wait ends with an answer stored after the reply, with the ticket handed
 * to a person, or after {@link OPENING_ANSWER_MS}.
 *
 * @example awaitsAnswer({ send, status: 'OPEN', messages, now: Date.now() }) // true
 */
export function awaitsAnswer({
  send,
  status,
  messages,
  now,
}: {
  send: PendingSend;
  status: TicketResponseDto['status'];
  messages: MessageResponseDto[];
  now: number;
}): boolean {
  if (!send.unstreamed || !send.messageId) return false;
  if (!BEFORE_ESCALATION.has(status)) return false;
  if (now >= Date.parse(send.createdAt) + OPENING_ANSWER_MS) return false;
  return !isAnswered(send.messageId, messages);
}

/** Whether the assistant's message came after the question `askedId`. */
function isAnswered(
  askedId: string | undefined,
  messages: MessageResponseDto[],
): boolean {
  const asked = messages.find((message) => message.id === askedId);
  return messages.some(
    (message) =>
      asked !== undefined &&
      message.isAiGenerated &&
      Date.parse(message.createdAt) >= Date.parse(asked.createdAt),
  );
}

/**
 * Reads every {@link ANSWER_REFETCH_MS} while `waits`, and once more when the
 * wait is over: it can run out while no timer runs (a suspended tab, an app in
 * the background), with the answer stored meanwhile.
 *
 * @returns stops the reading.
 *
 * @example useEffect(() => readUntilAnswered(waits, () => refetch({ messages: true, ticket: true })), [waits, refetch]);
 */
export function readUntilAnswered(
  waits: () => boolean,
  read: () => void,
): () => void {
  if (!waits()) return () => undefined;
  const timer = setInterval(() => {
    read();
    if (!waits()) clearInterval(timer);
  }, ANSWER_REFETCH_MS);
  return () => clearInterval(timer);
}

/**
 * Whether an answer is on its way, streaming here or not: no "Ask a person" is
 * offered while one is.
 */
export function answerComing(answers: LiveAnswer[]): boolean {
  return answers.some(
    ({ state }) => state === 'streaming' || state === 'interrupted',
  );
}

/** Whether an answer cut off here was stored, or handed to a person, after all. */
function storedSince(
  { state, askedId }: LiveAnswer,
  messages: MessageResponseDto[],
): boolean {
  return (
    (state === 'failed' || state === 'interrupted') &&
    isAnswered(askedId, messages)
  );
}

/**
 * The live answers as the thread bears them out. One cut off here gives way to
 * the message stored since: the answer, or the notice that a person has the
 * question. An interrupted one has failed once a read of the thread, completed
 * {@link INTERRUPTED_ANSWER_MS} after its connection dropped, is still without
 * it. No read completes offline, so until then it waits.
 *
 * @param readAt when `messages` were read, in epoch ms by this client's clock.
 *
 * @example settleAnswers({ answers: live.answers, messages, readAt: query.dataUpdatedAt })
 */
export function settleAnswers({
  answers,
  messages,
  readAt,
}: {
  answers: LiveAnswer[];
  messages: MessageResponseDto[];
  readAt: number;
}): LiveAnswer[] {
  return answers
    .filter((answer) => !storedSince(answer, messages))
    .map((answer) =>
      answer.state === 'interrupted' &&
      readAt >= Date.parse(answer.interruptedAt!) + INTERRUPTED_ANSWER_MS
        ? { ...answer, state: 'failed' }
        : answer,
    );
}

/** An AI answer this tab asked for, as it streams in. Never stored as such. */
export type LiveAnswer = {
  streamId: string;
  text: string;
  startedAt: string;
  /**
   * `interrupted`: the connection dropped, and the server goes on writing it.
   * `unreached`: never streamed at all, which the thread infers when the
   * opening's answer hasn't come in its wait (never a server state).
   */
  state: LiveAnswerState;
  /** Set when done: the stored message that replaces this entry. */
  messageId?: string;
  /** The question's stored message, once known. */
  askedId?: string;
  /** When the connection dropped, for an `interrupted` one. */
  interruptedAt?: string;
};

/** Something that happened TO the ticket, shown centered, with no author. */
export type Notice = {
  kind: 'escalated' | 'ai-unavailable';
  at: string;
  id: string;
};

export type Entry =
  | { kind: 'description'; id: string; at: string; mine: boolean }
  | {
      kind: 'message';
      id: string;
      at: string;
      mine: boolean;
      message: MessageResponseDto;
      /** It tells of an escalation. It isn't an answer, so it takes no rating. */
      isNotice: boolean;
    }
  | {
      kind: 'pending';
      id: string;
      at: string;
      mine: true;
      pending: PendingSend;
    }
  | { kind: 'answer'; id: string; at: string; mine: false; answer: LiveAnswer }
  | { kind: 'notice'; id: string; at: string; mine: false; notice: Notice };

/**
 * The thread in time order: the ticket's description first (the requester's
 * opening entry), then the stored messages, the escalations from the status
 * history, and what this tab has live: replies still sending or failed,
 * answers streaming, and the AI-unavailable notice (`AT_CAP` is never
 * stored).
 *
 * A pending reply or a finished answer gives way to its stored message as
 * soon as the thread has it, so nothing shows twice; so does an answer cut off
 * here that the server went on to store. A live answer never comes before the
 * question it names. An escalation whose notice is in the thread has no line of
 * its own.
 *
 * @example buildThread({ ticket, messages, history, viewerId, pending: [], answers: [], notices: [] })
 */
export function buildThread({
  ticket,
  messages,
  history,
  viewerId,
  pending,
  answers,
  notices,
}: {
  ticket: TicketResponseDto;
  messages: MessageResponseDto[];
  history: TicketStatusChangeResponseDto[];
  viewerId: string | null;
  pending: PendingSend[];
  answers: LiveAnswer[];
  notices: Notice[];
}): Entry[] {
  const noticeIds = new Set(history.map(({ noticeId }) => noticeId));
  const stored = new Set(messages.map((message) => message.id));
  const storedSends = new Set(
    messages.map(({ clientMessageId }) => clientMessageId),
  );
  // A live answer's time is this client's clock, its question's the server's.
  const answerAt = ({ startedAt, askedId }: LiveAnswer) => {
    const asked = messages.find(({ id }) => id === askedId)?.createdAt;
    return asked && Date.parse(asked) > Date.parse(startedAt)
      ? asked
      : startedAt;
  };

  const entries: Entry[] = [
    {
      kind: 'description',
      id: `description:${ticket.id}`,
      at: ticket.createdAt,
      mine: ticket.authorId === viewerId,
    },
    ...messages.map((message): Entry => ({
      kind: 'message',
      id: message.id,
      at: message.createdAt,
      mine: !message.isAiGenerated && message.senderId === viewerId,
      message,
      isNotice: noticeIds.has(message.id),
    })),
    ...history
      .filter(
        ({ toStatus, noticeId }) =>
          toStatus === 'ESCALATED' && !(noticeId && stored.has(noticeId)),
      )
      .flatMap((change): Entry[] => [
        // An escalation at the cap says first that the assistant wasn't there.
        ...(change.reason === AT_CAP_REASON
          ? [
              {
                kind: 'notice' as const,
                id: `notice:cap:${change.id}`,
                at: change.changedAt,
                mine: false as const,
                notice: {
                  kind: 'ai-unavailable' as const,
                  at: change.changedAt,
                  id: `cap:${change.id}`,
                },
              },
            ]
          : []),
        {
          kind: 'notice',
          id: `notice:${change.id}`,
          at: change.changedAt,
          mine: false,
          notice: { kind: 'escalated', at: change.changedAt, id: change.id },
        },
      ]),
    ...notices.map((notice): Entry => ({
      kind: 'notice',
      id: `notice:${notice.id}`,
      at: notice.at,
      mine: false,
      notice,
    })),
    ...pending
      .filter(
        (send) =>
          !(send.messageId && stored.has(send.messageId)) &&
          !storedSends.has(send.clientMessageId),
      )
      .map((send): Entry => ({
        kind: 'pending',
        id: `pending:${send.clientMessageId}`,
        at: send.createdAt,
        mine: true,
        pending: send,
      })),
    ...answers
      .filter((answer) => !(answer.messageId && stored.has(answer.messageId)))
      .filter((answer) => answer.state !== 'done' || answer.messageId)
      .filter((answer) => !storedSince(answer, messages))
      .map((answer): Entry => ({
        kind: 'answer',
        id: `answer:${answer.streamId}`,
        at: answerAt(answer),
        mine: false,
        answer,
      })),
  ];

  // Stable: entries with the same time keep the order above.
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        Date.parse(a.entry.at) - Date.parse(b.entry.at) || a.index - b.index,
    )
    .map(({ entry }) => entry);
}

/**
 * The AI non-answers after which the requester may hand over to a person.
 * Only the latest one in the thread carries the button.
 */
export function lastNonAnswerId(entries: Entry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry.kind === 'message' &&
      entry.message.isAiGenerated &&
      (entry.message.answerStatus === 'DOC_MISSING' ||
        entry.message.answerStatus === 'REFUSED')
    ) {
      return entry.id;
    }
    if (
      entry.kind === 'answer' &&
      (entry.answer.state === 'failed' || entry.answer.state === 'stopped')
    ) {
      return entry.id;
    }
  }
  return null;
}

/** A notice's sentence: an agent is told why, the requester what comes next. */
export function noticeText(
  kind: Notice['kind'],
  perspective: Perspective,
): string {
  const agent = perspective === 'agent';
  if (kind === 'escalated') {
    return agent
      ? 'Escalated to the support team.'
      : 'Escalated to the support team. A person will reply here.';
  }
  return agent
    ? 'The assistant wasn’t available: the AI limit is reached.'
    : 'The assistant isn’t available right now.';
}

/**
 * How long a message stays editable, from its own window (the server's
 * `MESSAGE_EDIT_WINDOW_MINUTES`, which the client is never sent).
 *
 * @example editWindow({ createdAt: '2026-10-10T09:00:00Z', editableUntil: '2026-10-10T09:15:00Z' }) // '15 minutes'
 */
export function editWindow(
  message: Pick<MessageResponseDto, 'createdAt' | 'editableUntil'>,
): string {
  const minutes = Math.round(
    (Date.parse(message.editableUntil!) - Date.parse(message.createdAt)) /
      60_000,
  );
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}
