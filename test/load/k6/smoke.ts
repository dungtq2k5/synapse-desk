/**
 * Smoke: one VU per flow, a couple of iterations, to prove the scripts against
 * the stack. A failed check fails the run; latency isn't judged here.
 *
 * No route in these flows calls AI: an agent's reply, a requester's message
 * (sent over REST with `invokeAi: false`, where the web asks for an answer over
 * the socket), assigning, the lists and the notifications.
 */

import { check, sleep } from 'k6';
import http from 'k6/http';
import { Trend } from 'k6/metrics';
import { clearTimeout, setTimeout } from 'k6/timers';
import {
  type Accounts,
  type Slot,
  any,
  call,
  dataOf,
  fresh,
  mySlot,
  signInSlots,
} from './lib/session.ts';
import { openSocket } from './lib/socket.ts';

const accounts = JSON.parse(open(__ENV.ACCOUNTS)) as Accounts;

/** From the agent's reply leaving to the requester's socket receiving `message:new`. */
const replyToSocket = new Trend('reply_to_socket', true);

const FLOWS = ['agent', 'requester', 'notifications', 'live'] as const;
const once = (exec: string, iterations = 2) => ({
  executor: 'shared-iterations' as const,
  exec,
  vus: 1,
  iterations,
  maxDuration: '2m',
});

export const options = {
  scenarios: {
    agent: once('agent'),
    requester: once('requester'),
    notifications: once('notifications'),
    live: once('live'),
  },
  setupTimeout: '2m',
  summaryTrendStats: ['p(50)', 'p(90)', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    checks: ['rate==1'],
    // Listed so the summary reports each flow on its own; no limit yet.
    ...Object.fromEntries(
      FLOWS.map((flow) => [`http_req_duration{flow:${flow}}`, ['max>=0']]),
    ),
  },
};

export function setup(): Slot[] {
  return signInSlots(accounts, FLOWS.length);
}

/** The ticket list, one ticket and its thread, taking it, and a reply. */
export function agent(slots: Slot[]): void {
  const { agent: me, tickets } = mySlot(slots);
  call(me, 'GET', '/tickets?page=1&limit=20', 'GET /tickets', 'agent');
  call(
    me,
    'GET',
    '/tickets?status=OPEN&page=2&limit=20',
    'GET /tickets',
    'agent',
  );
  const ticket = any(tickets);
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
  sleep(0.5);
}

/** My requests, one request's thread, and a message on it. */
export function requester(slots: Slot[]): void {
  const { requester: me, requesterTicketIds } = mySlot(slots);
  call(me, 'GET', '/tickets?page=1&limit=20', 'GET /tickets', 'requester');
  const ticketId = any(requesterTicketIds);
  call(me, 'GET', `/tickets/${ticketId}`, 'GET /tickets/:id', 'requester');
  call(
    me,
    'GET',
    `/tickets/${ticketId}/messages?page=1&limit=20`,
    'GET /tickets/:id/messages',
    'requester',
  );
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
  sleep(0.5);
}

/** The feed and the unread count. */
export function notifications(slots: Slot[]): void {
  const { requester: me } = mySlot(slots);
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
  sleep(0.5);
}

/**
 * The requester's socket joins one of their tickets; the agent replies on it,
 * and the time runs from the request to `message:new` for that message.
 */
export function live(slots: Slot[]): Promise<void> {
  const slot = mySlot(slots);
  const ticket = slot.tickets.find(
    (t) => t.requesterId === slot.requester.userId,
  );
  if (!ticket)
    throw new Error('the slot requester has no workable ticket in its tenant');
  // The agent answers as the assignee (only they may), taken before the clock
  // starts.
  const opened = dataOf<{ assignee: { id: string } | null }>(
    call(
      slot.agent,
      'GET',
      `/tickets/${ticket.id}`,
      'GET /tickets/:id',
      'live',
    ),
  );
  if (opened?.assignee?.id !== slot.agent.userId) {
    call(
      slot.agent,
      'POST',
      `/tickets/${ticket.id}/assign`,
      'POST /tickets/:id/assign',
      'live',
      {
        assigneeId: slot.agent.userId,
        departmentId: ticket.departmentId,
        reason: 'MANUAL',
      },
    );
  }

  return new Promise((resolve) => {
    const arrived = new Map<string, number>();
    let posted: { id: string; at: number } | undefined;
    let done = false;
    const finish = (ok: boolean, why: string): void => {
      if (done) return;
      done = true;
      check(null, { [`live: ${why}`]: () => ok });
      clearTimeout(deadline);
      socket.socket.close();
      resolve();
    };
    const settle = (): void => {
      const at = posted && arrived.get(posted.id);
      if (posted && at !== undefined) {
        replyToSocket.add(at - posted.at);
        finish(true, 'message:new received');
      }
    };
    const deadline = setTimeout(
      () => finish(false, 'message:new received'),
      10_000,
    );

    const socket = openSocket(fresh(slot.requester), (name, payload, live) => {
      if (name === 'connection:refused') finish(false, 'socket accepted');
      else if (name === 'connection:ready') live.emit('ticket:join', ticket.id);
      else if (name === 'ticket:joined') {
        const at = Date.now();
        void http
          .asyncRequest(
            'POST',
            `${__ENV.BASE_URL}/api/v1/tickets/${ticket.id}/messages`,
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
              console.warn(
                `live reply ${res.status}: ${res.body as string} (GET said assignee ${opened?.assignee?.id ?? 'none'}, me ${slot.agent.userId})`,
              );
              return finish(false, `reply posted (${res.status})`);
            }
            posted = { id, at };
            settle();
          });
      } else if (name === 'message:new') {
        const id = (payload as { messageId?: string }).messageId;
        if (id) arrived.set(id, Date.now());
        settle();
      }
    });
  });
}
