/**
 * @file The realtime wire vocabulary: the room names and event names a client
 * and the gateway must agree on exactly.
 *
 * **In `packages/contracts` rather than in the gateway** because three kinds of
 * consumer need the same strings: the gateway itself, its test suites, and the
 * contract harness that drives a gateway as a black box from outside every
 * workspace — a relative import out of `services/api-gateway` is what
 * `image-contract.spec.ts` refuses.
 *
 * Everything that is the gateway's own MECHANISM — presence states, the typing
 * TTL, the per-event rate limits — stays in
 * `services/api-gateway/src/modules/realtime/realtime.config.ts`. What lives here
 * is only what travels on the wire.
 */

// Room names and outbound event names — the two strings a client and the server
// must agree on exactly, declared once.
//
// Template-literal types rather than bare `string`: a room built as
// `user${id}` (missing colon) or `tickets:${id}` (plural) is a compile error
// here, where the alternative is a broadcast that reaches nobody and reports
// nothing. There is no runtime error for emitting into a room that does not
// exist — Socket.IO simply delivers to the zero sockets in it.

import type { OrgStatus } from '../configs/organization.config';
import type { AnswerStatus } from '../configs/ticket.config';

export type UserRoom = `user:${string}`;
export type OrgRoom = `org:${string}`;
export type TicketRoom = `ticket:${string}`;
export type TicketInternalRoom = `ticket:${string}:internal`;
export type DeptRoom = `dept:${string}`;
export type RealtimeRoom =
  UserRoom | OrgRoom | TicketRoom | TicketInternalRoom | DeptRoom;

export const userRoom = (userId: string): UserRoom => `user:${userId}`;
export const orgRoom = (organizationId: string): OrgRoom =>
  `org:${organizationId}`;
export const ticketRoom = (ticketId: string): TicketRoom =>
  `ticket:${ticketId}`;

/**
 * The AGENT-ONLY half of a ticket room.
 *
 * Internal notes fan out here rather than to `ticket:{id}`, whose members
 * include the ticket's author. Joined only by sockets holding `ticket.read.all`
 * at join time — so a revoked permission lands on the next join, not
 * immediately. That is the boundary, stated rather than implied.
 *
 * See `docs/decisions/0023-internal-notes-are-stripped-before-serialization.md`.
 */
export const ticketInternalRoom = (ticketId: string): TicketInternalRoom =>
  `ticket:${ticketId}:internal`;

/**
 * A department's room.
 *
 * Exists for `document:indexed`. A department-scoped document is invisible to
 * users outside its departments, so announcing it on `org:{id}` would disclose
 * its existence and title to exactly the people the department boundary
 * excludes. Sockets join these at connection from the `departmentIds` already in
 * the verified JWT — no authorization call, for the same reason `user:` and
 * `org:` need none: the ids come from a token the client cannot forge.
 */
export const deptRoom = (departmentId: string): DeptRoom =>
  `dept:${departmentId}`;

/**
 * Where a client connects: the one Socket.IO namespace, on the `/socket.io`
 * path, e.g. `io('/ws', { path: '/socket.io' })`. A client on the root
 * namespace connects and then receives nothing, `connection:ready` included.
 */
export const REALTIME_SOCKET = { namespace: '/ws' } as const;

/**
 * Events the SERVER emits to clients.
 *
 * Named from the client's point of view (`ticket:updated`, not
 * `ticket.status_changed`) and deliberately COARSER than the NATS patterns
 * behind them: a UI re-renders a ticket the same way whether it was assigned,
 * reassigned or had its status changed, and three events it handles identically
 * is three subscriptions to keep in step.
 *
 * The full domain event travels in the payload, so a client that does want the
 * distinction reads `payload.pattern` — the same discriminant every other
 * consumer switches on.
 */
// An `as const` map with a derived union, NOT an `enum`: these values are wire
// strings a client matches literally, and the union keeps them assignable from
// a plain string literal. Same shape as `CLIENT_EVENTS` and `CACHE_SCOPES`.
export const REALTIME_EVENTS = {
  /** Any change to a ticket's own fields. Room: `ticket:{id}` and `org:{id}`. */
  ticketUpdated: 'ticket:updated',
  /** A ticket was created. Room: `org:{id}`. */
  ticketCreated: 'ticket:created',
  /** This ticket is now YOURS. Room: `user:{assigneeId}` — personal, not the
   * ticket room, because it is a call to action rather than a state change. */
  ticketAssigned: 'ticket:assigned',
  /** A new message in the thread. Room: `ticket:{id}`. */
  messageNew: 'message:new',
  /** Emitted to the joining socket alone, confirming a `ticket:join`. */
  ticketJoined: 'ticket:joined',

  /** An edit. Room: `ticket:{id}` or its `:internal` half. */
  messageUpdated: 'message:updated',
  /**
   * A REDACTION, carrying no content.
   *
   * The row survives with `content` replaced; this announces *that* it happened
   * plus the message id. Sending the old content in a "deleted" event is the
   * most direct way to defeat a redaction.
   */
  messageDeleted: 'message:deleted',

  /**
   * Someone is replying in this thread. Room: `ticket:{id}`, minus the sender.
   *
   * Carries a TTL and the CLIENT expires it — `typing:stop` is a hint that a
   * closed tab, a dead battery or a lost network all skip, and server-side
   * timers per socket per ticket are state a stateless gateway does not want
   * and would multiply by instance count.
   */
  typing: 'typing',

  /** A user's availability changed. Room: `org:{id}`. */
  presence: 'presence',

  /**
   * Who is in a ticket now: the agents joined to `ticket:{id}`, sent on every
   * join, leave and disconnect. Room: `ticket:{id}:internal`, so an end user
   * never learns who is reading their ticket. Payload: `TicketViewersPayload`.
   */
  ticketViewers: 'ticket:viewers',

  /** One token of a streaming AI answer. Emitted to the REQUESTING SOCKET. */
  aiStreamChunk: 'ai:stream:chunk',
  /**
   * The stream finished: final text, citations and the message id.
   *
   * Emitted alongside `message:new`, and that is not duplication — they answer
   * different questions. "Your stream finished, here is the message id" versus
   * "a message appeared in this thread". A client receiving both reconciles on
   * the id, which is why this carries it.
   */
  aiStreamDone: 'ai:stream:done',
  /** The stream failed. Never used for the budget cap. */
  aiStreamError: 'ai:stream:error',
  /**
   * Files that were NOT sent to the model.
   *
   * Its own event rather than a field on `aiStreamDone`, because it fires
   * BEFORE the answer: a user watching an answer stream in about a screenshot
   * they attached should learn it was skipped while they are still reading,
   * not in the frame that closes the stream.
   *
   * Carries file NAMES only. The contents are the thing that could not be sent.
   */
  aiStreamAttachmentsSkipped: 'ai:stream:attachments-skipped',

  /** A document finished indexing. Rooms: uploader, plus `dept:` or `org:`. */
  documentIndexed: 'document:indexed',
  /** Indexing failed. Room: the UPLOADER only — a failure is not department news. */
  documentFailed: 'document:failed',

  /**
   * Emitted to a socket once the SERVER has finished authenticating it and
   * joining its identity rooms.
   *
   * Not cosmetic. Socket.IO fires `connect` on the client as soon as the
   * transport is up, which is BEFORE `handleConnection` has verified the token
   * and populated `client.data.user` — so a client that emits `ticket:join`
   * immediately on `connect` races the server and is told it is unauthorized,
   * intermittently and unreproducibly. This frame is the "you may start
   * talking" signal, and clients must wait for it.
   */
  connectionReady: 'connection:ready',

  /**
   * Sent just before the server disconnects a socket it won't keep, carrying
   * why (`CONNECTION_REFUSED_CODES`). The disconnect that follows is
   * `io server disconnect`, which socket.io never retries on its own, so the
   * client decides when to try again from this code.
   */
  connectionRefused: 'connection:refused',

  /**
   * A new in-app notification — the toast payload. Room: `user:{recipientId}`.
   *
   * Carries the whole row so the client renders and deep-links without a
   * follow-up fetch.
   */
  notificationNew: 'notification:new',

  /**
   * An existing notification was COALESCED — same group key, higher count.
   *
   * Without this the client stacks a twelfth toast for a thread it is already
   * showing one for, and grouping exists in the database while being invisible
   * in the UI — which is the same shape of failure as a subject with no
   * subscriber.
   */
  notificationUpdated: 'notification:updated',

  /**
   * Read or archived ON ANOTHER DEVICE.
   *
   * `read_at` is per-row rather than per-connection, so without this two open
   * tabs disagree until one of them refreshes and dismissing on mobile leaves
   * the desktop badge lit.
   */
  notificationRead: 'notification:read',

  /**
   * The authoritative unread total, pushed on every change.
   *
   * Lets a client stop polling `GET /notifications/unread-count` and avoids the
   * drift that comes from incrementing a local counter — which is always wrong
   * eventually, because a notification can be read somewhere else.
   */
  notificationUnreadCount: 'notification:unread-count',
} as const;

export type RealtimeEvent =
  (typeof REALTIME_EVENTS)[keyof typeof REALTIME_EVENTS];

/**
 * Why a socket was refused (`connectionRefused`'s `data.code`).
 *
 * - `UNAUTHENTICATED`: no session, or an expired or revoked one. A refresh
 *   may help.
 * - `RATE_LIMITED`: the address's handshake budget is spent. Only waiting
 *   helps.
 * - `ORGANIZATION_UNAVAILABLE`: the organization's status refuses reads
 *   (frozen, or closed), at the handshake or when it changes. Reconnecting
 *   won't help; `data.organizationStatus` names the status (absent for a
 *   closed workspace, as over HTTP) and `message` is the gate's sentence.
 * - `SERVICE_UNAVAILABLE`: the organization's status couldn't be read (no
 *   cached answer, and auth-service unreachable), as HTTP's 503 for the same
 *   case. Retrying after a wait helps; signing in again doesn't.
 */
export const CONNECTION_REFUSED_CODES = {
  unauthenticated: 'UNAUTHENTICATED',
  rateLimited: 'RATE_LIMITED',
  organizationUnavailable: 'ORGANIZATION_UNAVAILABLE',
  serviceUnavailable: 'SERVICE_UNAVAILABLE',
} as const;

export type ConnectionRefusedCode =
  (typeof CONNECTION_REFUSED_CODES)[keyof typeof CONNECTION_REFUSED_CODES];

/**
 * A refusal frame's code, narrowed: socket data is untyped, and a code this
 * client doesn't know reads as no code.
 *
 * @example connectionRefusedCodeOf('RATE_LIMITED') // 'RATE_LIMITED'
 */
export function connectionRefusedCodeOf(
  value: unknown,
): ConnectionRefusedCode | undefined {
  return Object.values(CONNECTION_REFUSED_CODES).find((code) => code === value);
}

/** One agent in a ticket; `fullName` is null when it couldn't be resolved. */
export type TicketViewer = { id: string; fullName: string | null };

/** `ticket:viewers`' payload: every agent in the ticket now, the receiver included. */
export type TicketViewersPayload = {
  ticketId: string;
  viewers: TicketViewer[];
};

/**
 * How the gateway wraps the frames it builds itself (typing, the answer
 * stream, acks): `data` is the payload. The relayed domain events come bare.
 */
export type RealtimeFrame<T> = {
  success: boolean;
  message: string;
  data: T | null;
};

/** `typing`: someone is replying. The client expires it after `ttlMs`. */
export type TypingPayload = {
  ticketId: string;
  userId: string;
  isTyping: boolean;
  ttlMs: number;
};

/** `ticket:joined`: an authorized `ticket:join`. */
export type TicketJoinedPayload = { ticketId: string };

/** `ai:stream:chunk`: one token, to the requesting socket alone. */
export type AiStreamChunkPayload = {
  streamId: string;
  ticketId: string;
  /** The question's message: a token can arrive before the ack that names it. */
  askedMessageId: string;
  token: string;
};

/**
 * Frame status for an answer status this build does not recognize: a client
 * switches on the name, so it needs a default arm it can spell.
 */
export const UNSPECIFIED_FRAME_STATUS = 'UNSPECIFIED';

/** Every value `ai:stream:done` may carry in `status`. */
export type FrameAnswerStatus = AnswerStatus | typeof UNSPECIFIED_FRAME_STATUS;

/**
 * `ai:stream:done`: the stream finished. `messageId` is `null` when the answer
 * was never stored (the cap path, which escalated instead). The frame also
 * carries `citations`, in the REST citation shape.
 */
export type AiStreamDonePayload = {
  streamId: string;
  ticketId: string;
  messageId: string | null;
  content: string;
  escalated: boolean;
  status: FrameAnswerStatus;
};

/** `ai:stream:error`'s rider: which stream died. */
export type AiStreamErrorPayload = { streamId: string; ticketId: string };

/** `ai:stream:attachments-skipped`: files the model was not given, by name. */
export type AiStreamAttachmentsSkippedPayload = {
  ticketId: string;
  fileNames: string[];
};

/**
 * `message:send`'s ack: the stored message, the answer stream when the AI was
 * asked (absent otherwise), and the files that didn't attach.
 */
export type MessageSendAckPayload = {
  messageId: string;
  streamId?: string;
  skippedAttachments: string[];
};

/**
 * What a user's presence can be. Deliberately small: every state must mean
 * something a colleague would act on differently.
 */
export const PRESENCE_STATES = ['online', 'away', 'busy', 'offline'] as const;

export type PresenceState = (typeof PRESENCE_STATES)[number];

/** `presence:update`'s ack: the state now held. */
export type PresenceUpdateAckPayload = { state: PresenceState };

/** `ai:stream:cancel`'s ack: whether a stream this socket owns was canceled. */
export type AiStreamCancelAckPayload = { canceled: boolean };

/**
 * `connection:refused`'s payload: why the socket is about to be disconnected.
 * With `ORGANIZATION_UNAVAILABLE`, the organization's status (`FROZEN`);
 * absent for a closed workspace, as over HTTP.
 */
export type ConnectionRefusedPayload = {
  code: ConnectionRefusedCode;
  organizationStatus?: OrgStatus;
};

/**
 * `notification:unread-count`: the badge number, sent bare (not in a
 * `RealtimeFrame`). `countedAt` is when the database counted it (ISO 8601): a
 * client keeps the newest count it has, from any source.
 */
export type UnreadCountPayload = { count: number; countedAt: string };

/** Events the CLIENT emits to the server. */
export const CLIENT_EVENTS = {
  ticketJoin: 'ticket:join',
  ticketLeave: 'ticket:leave',
  messageSend: 'message:send',
  typingStart: 'typing:start',
  typingStop: 'typing:stop',
  presenceUpdate: 'presence:update',
  aiStreamCancel: 'ai:stream:cancel',
} as const;

/**
 * Any event a client may emit.
 *
 * Derived from the registry rather than written out, so a new entry in
 * `CLIENT_EVENTS` widens every signature that accepts one — and, because
 * `WS_EVENT_LIMITS` is `satisfies Record<ClientEvent, ...>`, forgetting to give
 * that new event a rate limit is a compile error rather than an unmetered
 * handler.
 */
export type ClientEvent = (typeof CLIENT_EVENTS)[keyof typeof CLIENT_EVENTS];
