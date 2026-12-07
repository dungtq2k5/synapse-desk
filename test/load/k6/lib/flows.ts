/**
 * What each role does, shared by the smoke, load and stress scenarios.
 *
 * No route here calls AI: an agent's reply, a requester's message (sent over
 * REST with `invokeAi: false`, where the web asks for an answer over the
 * socket), assigning, the lists and the notifications.
 */

import { check, fail } from 'k6';
import http from 'k6/http';
import { Trend } from 'k6/metrics';
import { clearTimeout, setTimeout } from 'k6/timers';
import {
  any,
  call,
  dataOf,
  forbidden,
  fresh,
  type Session,
  type Slot,
} from './session.ts';
import { openSocket, type Live } from './socket.ts';

/** From the agent's reply leaving to the requester's socket receiving `message:new`. */
export const replyToSocket = new Trend('reply_to_socket', true);

type AgentSlot = Extract<Slot, { role: 'agent' }>;
type RequesterSlot = Extract<Slot, { role: 'requester' }>;
type LiveSlot = Extract<Slot, { role: 'live' }>;

/** The ticket list, one of its tickets and the thread, taking it, and (sometimes) a reply. */
export function agentTurn(slot: AgentSlot, replyChance = 1): void {
  const me = slot.agent;
  const page = 1 + Math.floor(Math.random() * 3);
  call(me, 'GET', `/tickets?page=${page}&limit=20`, 'GET /tickets', 'agent');
  const ticket = any(slot.tickets);
  const opened = dataOf<{ assignee: { id: string } | null }>(
    call(me, 'GET', `/tickets/${ticket.id}`, 'GET /tickets/:id', 'agent'),
  );
  call(
    me,
    'GET',
    `/tickets/${ticket.id}/messages?page=1&limit=20`,
    'GET /tickets/:id/messages',
    'agent',
  );
  if (Math.random() >= replyChance) return;
  // Only the assignee may answer, so the agent takes the ticket first, as one
  // does in the web; a ticket already theirs isn't assigned again.
  if (opened?.assignee?.id !== me.userId) {
    call(
      me,
      'POST',
      `/tickets/${ticket.id}/assign`,
      'POST /tickets/:id/assign',
      'agent',
      {
        assigneeId: me.userId,
        departmentId: ticket.departmentId,
        reason: 'MANUAL',
      },
    );
  }
  call(
    me,
    'POST',
    `/tickets/${ticket.id}/messages`,
    'POST /tickets/:id/messages',
    'agent',
    {
      content: 'Thanks for the details, looking into it now.',
      isInternalNote: false,
      invokeAi: false,
    },
  );
}

/** My requests, the request's thread, (sometimes) a message on it, and the notifications. */
export function requesterTurn(slot: RequesterSlot, messageChance = 1): void {
  const me = slot.requester;
  const ticketId = any(slot.ticketIds);
  call(me, 'GET', '/tickets?page=1&limit=20', 'GET /tickets', 'requester');
  call(me, 'GET', `/tickets/${ticketId}`, 'GET /tickets/:id', 'requester');
  call(
    me,
    'GET',
    `/tickets/${ticketId}/messages?page=1&limit=20`,
    'GET /tickets/:id/messages',
    'requester',
  );
  if (Math.random() < messageChance) {
    call(
      me,
      'POST',
      `/tickets/${ticketId}/messages`,
      'POST /tickets/:id/messages',
      'requester',
      {
        content: 'Any update on this?',
        invokeAi: false,
      },
    );
  }
  call(
    me,
    'GET',
    '/notifications?limit=20',
    'GET /notifications',
    'notifications',
  );
  call(
    me,
    'GET',
    '/notifications/unread-count',
    'GET /notifications/unread-count',
    'notifications',
  );
}

/** The live slot's agent takes its ticket, before any clock starts. */
export function takeLiveTicket(slot: LiveSlot): void {
  const opened = dataOf<{ assignee: { id: string } | null }>(
    call(
      slot.agent,
      'GET',
      `/tickets/${slot.ticket.id}`,
      'GET /tickets/:id',
      'live',
    ),
  );
  if (opened?.assignee?.id !== slot.agent.userId) {
    call(
      slot.agent,
      'POST',
      `/tickets/${slot.ticket.id}/assign`,
      'POST /tickets/:id/assign',
      'live',
      {
        assigneeId: slot.agent.userId,
        departmentId: slot.ticket.departmentId,
        reason: 'MANUAL',
      },
    );
  }
}

/**
 * This VU's measurement in flight, called on each `message:new`: a VU runs one
 * at a time.
 */
let awaitingReply = (): void => undefined;

/**
 * The live measurement, on a requester socket already joined to the slot's
 * ticket: the agent replies, and the time runs from the request to
 * `message:new` for that message (`arrivals`, filled by `openLive`). `done`
 * says whether it arrived within 10 s.
 */
export function measureReply(
  slot: LiveSlot,
  arrivals: Map<string, number>,
  done: (ok: boolean) => void,
): void {
  const at = Date.now();
  let settled = false;
  const finish = (ok: boolean, why: string): void => {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    check(null, { [`live: ${why}`]: () => ok });
    done(ok);
  };
  const deadline = setTimeout(
    () => finish(false, 'message:new received'),
    10_000,
  );
  let posted: string | undefined;
  const settle = (): void => {
    const arrived = posted === undefined ? undefined : arrivals.get(posted);
    if (arrived !== undefined) {
      replyToSocket.add(arrived - at);
      finish(true, 'message:new received');
    }
  };
  void http
    .asyncRequest(
      'POST',
      `${__ENV.BASE_URL}/api/v1/tickets/${slot.ticket.id}/messages`,
      JSON.stringify({
        content: 'Here is what I found.',
        isInternalNote: false,
        invokeAi: false,
      }),
      {
        headers: {
          Cookie: `access_token=${fresh(slot.agent).access}`,
          'Content-Type': 'application/json',
        },
        jar: new http.CookieJar(),
        tags: { name: 'POST /tickets/:id/messages', flow: 'live' },
      },
    )
    .then((res) => {
      const id = dataOf<{ message: { id: string } }>(res)?.message.id;
      if (!id) {
        if (res.status === 403)
          forbidden.add(1, {
            name: 'POST /tickets/:id/messages',
            flow: 'live',
          });
        console.warn(
          `live reply ${res.status}: ${res.body as string} (ticket ${slot.ticket.id}, agent ${slot.agent.userId})`,
        );
        return finish(false, `reply posted (${res.status})`);
      }
      posted = id;
      settle();
    });
  // A `message:new` that beat the response is already in `arrivals`; one that
  // comes later settles it from the socket handler.
  awaitingReply = settle;
}

/**
 * Opens `session`'s socket, joins `ticketId` if given, and calls `ready` once
 * the socket is usable (joined, when there's a ticket). `message:new` ids land
 * in `arrivals`, and every other event goes to `other`. A refused socket fails
 * a check and closes.
 */
export function openLive(
  session: Session,
  ticketId: string | undefined,
  arrivals: Map<string, number>,
  ready: (live: Live) => void,
  other: (name: string, payload: unknown) => void = () => undefined,
): Live {
  return openSocket(session, (name, payload, live) => {
    if (name === 'connection:refused') {
      check(null, { 'socket accepted': () => false });
      live.socket.close();
    } else if (name === 'connection:ready') {
      check(null, { 'socket accepted': () => true });
      if (ticketId) live.emit('ticket:join', ticketId);
      else ready(live);
    } else if (name === 'ticket:joined') ready(live);
    else if (name === 'message:new') {
      const id = (payload as { messageId?: string }).messageId;
      if (id) arrivals.set(id, Date.now());
      awaitingReply();
    } else other(name, payload);
  });
}

/** The slot's role, or a loud failure: a scenario met a slot it has no flow for. */
export function unexpected(slot: never): never {
  return fail(`no flow for slot ${JSON.stringify(slot)}`);
}

/**
 * The summary every scenario prints: p50, p90, p95 and p99, and each flow on
 * its own (listed as thresholds that always pass, which is how k6 reports a
 * tagged subset; no limit is set until the baseline is read).
 */
export const SUMMARY = {
  summaryTrendStats: ['p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds: Object.fromEntries(
    ['agent', 'requester', 'notifications', 'live', 'refresh'].map((flow) => [
      `http_req_duration{flow:${flow}}`,
      ['max>=0'],
    ]),
  ) as Record<string, string[]>,
};

/**
 * Keeps `session`'s socket open until `endAt`, running `turn` on it now and
 * then: after a random first wait (so the VUs don't move in step), then every
 * `thinkMs()`. The iteration lasts as long as the socket.
 */
export function holdSocket(
  session: Session,
  endAt: number,
  thinkMs: () => number,
  turn: () => void,
): Promise<void> {
  return new Promise((resolve) => {
    const live = openLive(session, undefined, new Map(), () => {
      const tick = (): void => {
        if (Date.now() >= endAt) return live.socket.close();
        turn();
        setTimeout(tick, Math.min(thinkMs(), Math.max(0, endAt - Date.now())));
      };
      setTimeout(tick, Math.random() * thinkMs());
    });
    live.socket.onclose = () => resolve();
  });
}

/**
 * The live slot on a long-held socket: its agent takes the ticket, the
 * requester's socket joins it, and a reply is measured every `everyMs` until
 * `endAt` (once when `endAt` is now).
 */
export function liveLoop(
  slot: LiveSlot,
  endAt: number,
  everyMs: number,
): Promise<void> {
  takeLiveTicket(slot);
  return new Promise((resolve) => {
    const arrivals = new Map<string, number>();
    const live = openLive(
      fresh(slot.requester),
      slot.ticket.id,
      arrivals,
      () => {
        const round = (): void =>
          measureReply(slot, arrivals, () => {
            // The socket stays open to the end, so the iteration does too.
            const left = endAt - Date.now();
            if (left > everyMs) setTimeout(round, everyMs);
            else setTimeout(() => live.socket.close(), Math.max(0, left));
          });
        round();
      },
    );
    live.socket.onclose = () => resolve();
  });
}
