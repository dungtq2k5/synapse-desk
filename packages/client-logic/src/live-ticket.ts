import { AnswerStatus, type FrameAnswerStatus } from '@synapsedesk/contracts';
import { andList } from './format';
import type { LiveAnswer, Notice, PendingSend } from './thread';

/** Files a message went without, and who did. */
export type Skipped = { by: 'send' | 'assistant'; names: string[] };

/**
 * @example skippedText({ by: 'assistant', names: ['invoice.heic'] }) // 'The assistant couldn’t read invoice.heic; the support team can still see it.'
 */
export function skippedText({ by, names }: Skipped): string {
  const files = andList(names);
  const one = names.length === 1;
  return by === 'send'
    ? `We couldn’t attach ${files}, so the answer doesn’t use ${one ? 'it' : 'them'}. You can attach ${one ? 'it' : 'them'} again below.`
    : `The assistant couldn’t read ${files}; the support team can still see ${one ? 'it' : 'them'}.`;
}

/** What one open ticket holds that the server doesn't store. */
export type LiveTicketState = {
  pending: PendingSend[];
  answers: LiveAnswer[];
  notices: Notice[];
  /**
   * Files a message went without, by the message's id, or by a live answer's
   * stream id until it is stored. Only this client knows: nothing stores them.
   */
  skipped: Record<string, Skipped>;
  /** Files the assistant won't read, named before their answer is known. */
  skippedEarly: string[] | null;
  /** Who is typing, and until when, by user id. */
  typing: Record<string, number>;
};

export const EMPTY_LIVE_TICKET: LiveTicketState = {
  pending: [],
  answers: [],
  notices: [],
  skipped: {},
  skippedEarly: null,
  typing: {},
};

/** What can happen to a {@link LiveTicketState}. `at` is an ISO moment. */
export type LiveTicketAction =
  | { type: 'sent'; send: PendingSend }
  | { type: 'retried'; clientMessageId: string }
  | { type: 'not-sent'; clientMessageId: string }
  /** The server stored the reply; `streamId` when its answer streams here. */
  | {
      type: 'stored';
      clientMessageId: string;
      messageId: string | undefined;
      skippedAttachments: string[];
      unstreamed: boolean;
      streamId?: string;
      at: string;
    }
  | { type: 'answer-skipped-files'; fileNames: string[] }
  | { type: 'answer-token'; streamId: string; token: string; at: string }
  | {
      type: 'answer-done';
      streamId: string;
      messageId: string | null;
      status: FrameAnswerStatus;
      at: string;
    }
  | { type: 'answer-failed'; streamId: string; at: string }
  | { type: 'answer-stopped'; streamId: string; at: string }
  /** The socket dropped: whatever was streaming reaches this client no more. */
  | { type: 'connection-lost'; at: string }
  /** An interrupted answer's wait is over, with nothing stored. */
  | { type: 'answer-overdue'; streamId: string }
  /** `until` null: they stopped. */
  | { type: 'typing'; userId: string; until: number | null }
  | { type: 'typing-expired'; now: number };

/**
 * One open ticket's unstored state after `action`: replies on their way,
 * answers streaming in, notices, files left out and who is typing.
 *
 * An answer that finished, failed or was stopped takes no more text, and no
 * files named after it: those are held for the answer that comes next.
 *
 * @example const [live, dispatch] = useReducer(liveTicket, EMPTY_LIVE_TICKET);
 */
export function liveTicket(
  state: LiveTicketState,
  action: LiveTicketAction,
): LiveTicketState {
  switch (action.type) {
    case 'sent':
      return { ...state, pending: [...state.pending, action.send] };
    case 'retried':
      return withSend(state, action.clientMessageId, { state: 'sending' });
    case 'not-sent':
      return withSend(state, action.clientMessageId, { state: 'failed' });
    case 'stored': {
      const { messageId, streamId } = action;
      let next = withSend(state, action.clientMessageId, {
        state: 'sending',
        messageId,
        unstreamed: action.unstreamed,
      });
      if (messageId) {
        next = withSkipped(next, messageId, {
          by: 'send',
          names: action.skippedAttachments,
        });
      }
      return streamId
        ? withAnswer(next, streamId, action.at, { askedId: messageId })
        : next;
    }
    case 'answer-skipped-files': {
      const streaming = state.answers
        .filter((answer) => answer.state === 'streaming')
        .at(-1);
      return streaming
        ? withSkipped(state, streaming.streamId, {
            by: 'assistant',
            names: action.fileNames,
          })
        : { ...state, skippedEarly: action.fileNames };
    }
    case 'answer-token': {
      const found = state.answers.find(
        ({ streamId }) => streamId === action.streamId,
      );
      if (found && found.state !== 'streaming') return state;
      return withAnswer(state, action.streamId, action.at, {
        text: (found?.text ?? '') + action.token,
      });
    }
    case 'answer-done': {
      const { streamId, messageId } = action;
      const next = withAnswer(state, streamId, action.at, {
        state: 'done',
        messageId: messageId ?? undefined,
      });
      const skipped = next.skipped[streamId];
      return {
        ...next,
        skipped:
          messageId && skipped
            ? { ...next.skipped, [messageId]: skipped }
            : next.skipped,
        // At the cap nothing is stored; the ticket escalated itself.
        notices:
          action.status === AnswerStatus.AT_CAP
            ? [
                ...next.notices,
                { kind: 'ai-unavailable', at: action.at, id: streamId },
              ]
            : next.notices,
      };
    }
    case 'answer-failed':
      return withAnswer(state, action.streamId, action.at, { state: 'failed' });
    case 'answer-stopped':
      return withAnswer(state, action.streamId, action.at, {
        state: 'stopped',
      });
    case 'connection-lost': {
      const cut = state.answers.filter(({ state }) => state === 'streaming');
      if (cut.length === 0) return state;
      const asked = new Set(cut.map(({ askedId }) => askedId));
      return {
        ...state,
        answers: state.answers.map((answer) =>
          cut.includes(answer)
            ? { ...answer, state: 'interrupted', interruptedAt: action.at }
            : answer,
        ),
        // The server goes on writing it, so the thread is read until it's there.
        pending: state.pending.map((send) =>
          send.messageId && asked.has(send.messageId)
            ? { ...send, unstreamed: true, cutOffAt: action.at }
            : send,
        ),
      };
    }
    case 'answer-overdue':
      return {
        ...state,
        answers: state.answers.map((answer) =>
          answer.streamId === action.streamId && answer.state === 'interrupted'
            ? { ...answer, state: 'failed' }
            : answer,
        ),
      };
    case 'typing': {
      const typing = { ...state.typing };
      if (action.until === null) delete typing[action.userId];
      else typing[action.userId] = action.until;
      return { ...state, typing };
    }
    case 'typing-expired':
      return {
        ...state,
        typing: Object.fromEntries(
          Object.entries(state.typing).filter(
            ([, until]) => until > action.now,
          ),
        ),
      };
  }
}

function withSend(
  state: LiveTicketState,
  clientMessageId: string,
  change: Partial<PendingSend>,
): LiveTicketState {
  return {
    ...state,
    pending: state.pending.map((send) =>
      send.clientMessageId === clientMessageId ? { ...send, ...change } : send,
    ),
  };
}

function withSkipped(
  state: LiveTicketState,
  id: string,
  skipped: Skipped,
): LiveTicketState {
  return skipped.names.length === 0
    ? state
    : { ...state, skipped: { ...state.skipped, [id]: skipped } };
}

/** The answer changed, or added; a new one takes the files held for it. */
function withAnswer(
  state: LiveTicketState,
  streamId: string,
  at: string,
  change: Partial<LiveAnswer>,
): LiveTicketState {
  if (state.answers.some((answer) => answer.streamId === streamId)) {
    return {
      ...state,
      answers: state.answers.map((answer) =>
        answer.streamId === streamId ? { ...answer, ...change } : answer,
      ),
    };
  }
  const added: LiveAnswer = {
    streamId,
    text: '',
    startedAt: at,
    state: 'streaming',
    ...change,
  };
  return withSkipped(
    { ...state, answers: [...state.answers, added], skippedEarly: null },
    streamId,
    { by: 'assistant', names: state.skippedEarly ?? [] },
  );
}
