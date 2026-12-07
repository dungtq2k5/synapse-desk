import type {
  MessagesControllerListV1Params,
  TicketResponseDtoPriority,
  TicketResponseDtoSource,
  TicketResponseDtoStatus,
  TicketsControllerListV1Params,
} from '@synapsedesk/api-client';

/** A page of the requests list: newest activity first. */
export const LIST_PAGE: TicketsControllerListV1Params = {
  page: 1,
  limit: 20,
  sortBy: 'updatedAt',
  sortOrder: 'DESC',
};

/** A ticket's thread: the newest 100 messages (shown oldest first). */
// ponytail: one page of 100; "Load earlier" when threads outgrow it.
export const THREAD_PAGE: MessagesControllerListV1Params = {
  page: 1,
  limit: 100,
  sortBy: 'createdAt',
  sortOrder: 'DESC',
};

/**
 * Whether these permissions make someone an agent: ticket-service's own rule,
 * holding `ticket.read.all` or `ticket.message.moderate`.
 *
 * @example isAgent(['ticket.read.all']) // true
 */
export function isAgent(permissionCodes: readonly string[]): boolean {
  return (
    permissionCodes.includes('ticket.read.all') ||
    permissionCodes.includes('ticket.message.moderate')
  );
}

export const STATUS_LABEL: Record<TicketResponseDtoStatus, string> = {
  NEW: 'New',
  OPEN: 'Open',
  PENDING_AGENT: 'Pending agent',
  ESCALATED: 'Escalated',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

export const PRIORITY_LABEL: Record<TicketResponseDtoPriority, string> = {
  LOW: 'Low',
  MEDIUM: 'Medium',
  HIGH: 'High',
  URGENT: 'Urgent',
};

/** How a request started; a web ticket reads "Web form" to its requester. */
export const SOURCE_LABEL: Record<TicketResponseDtoSource, string> = {
  WEB: 'Web form',
  CHAT: 'Chat',
  EMAIL: 'Email',
  API: 'API',
};

/** Statuses before a person has taken over: "Ask a person" is offered. */
export const BEFORE_ESCALATION: ReadonlySet<TicketResponseDtoStatus> = new Set([
  'NEW',
  'OPEN',
  'PENDING_AGENT',
]);

const TITLE_MIN = 3;
const TITLE_MAX = 255;

/**
 * The title a question is saved under: its first sentence, cut at the last
 * word boundary within 255 characters. A first sentence under 3 characters
 * gives way to the whole question, cut the same way; `null` when even that is
 * too short to be a title.
 *
 * @example titleFrom('When does the allowance reset? I started in March.') // 'When does the allowance reset?'
 * @example titleFrom('Hi') // null
 */
export function titleFrom(question: string): string | null {
  const whole = question.replace(/\s+/g, ' ').trim();
  const sentence = /^.*?[.!?](?=\s|$)/.exec(whole)?.[0] ?? whole;
  for (const text of [sentence, whole]) {
    const title = cutAtWord(text, TITLE_MAX);
    if (title.length >= TITLE_MIN) return title;
  }
  return null;
}

function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  return (space > 0 ? cut.slice(0, space) : text.slice(0, max)).trim();
}
