/**
 * Signed-in people for k6, and the requests they make.
 *
 * - **Signed in once, in `setup()`:** a scenario never measures sign-in unless
 *   it's about sign-in. Each slot is a distinct agent and a distinct requester
 *   of one tenant, and a VU uses only its own slot (`exec.vu.idInTest`): one
 *   account per VU, which refresh rotation demands — two VUs refreshing one
 *   account would present the same refresh token, and the second revokes the
 *   session.
 * - **Cookies sent explicitly, never through a jar.** The live scenario's VU
 *   acts as two people (the requester's socket, the agent's reply), and a
 *   shared jar would send one person's cookie as the other's.
 * - **Refreshed before the access token's 15 minutes run out,** tagged
 *   `flow:refresh`.
 */

import { check, fail } from 'k6';
import exec from 'k6/execution';
import http, {
  type RefinedParams,
  type RefinedResponse,
  type ResponseType,
} from 'k6/http';
import { Counter } from 'k6/metrics';

export const BASE = __ENV.BASE_URL;
const API = `${BASE}/api/v1`;

/** Refreshed this long after sign-in or the last refresh: under the 15-minute access token. */
const REFRESH_AFTER_MS = 12 * 60_000;

/** 429s, counted apart from errors: a 429 says the run met the throttler, not a fault. */
export const rateLimited = new Counter('rate_limited');

/** 403s, counted apart from other errors; each is logged with its body, which names the cause. */
export const forbidden = new Counter('forbidden');

// A 429 isn't a failed request in `http_req_failed`; `rate_limited` counts it.
http.setResponseCallback(http.expectedStatuses({ min: 200, max: 399 }, 429));

type Account = { id: string; email: string };

/** The seed's accounts file (`test/load/seed.ts`). */
export type Accounts = {
  password: string;
  tenants: {
    organizationId: string;
    adminId: string;
    agents: Account[];
    requesters: (Account & { ticketIds: string[] })[];
    tickets: { id: string; departmentId: string; requesterId: string }[];
    /** Opening sentences of the tenant's documents, for the AI scenario's questions. */
    phrases: string[];
  }[];
};

export type Session = {
  userId: string;
  access: string;
  refresh: string;
  /** When the pair was issued, in ms. */
  at: number;
};

type Ticket = Accounts['tenants'][number]['tickets'][number];

/**
 * What one VU acts as, and on: VU `n` takes slot `n` (`mySlot`), so every
 * account and every ticket belongs to exactly one VU.
 */
export type Slot =
  | { role: 'agent'; agent: Session; tickets: Ticket[] }
  | { role: 'requester'; requester: Session; ticketIds: string[] }
  | { role: 'live'; agent: Session; requester: Session; ticket: Ticket };

/** One person's cookie value from a response. */
function cookie(res: RefinedResponse<ResponseType>, name: string): string {
  const value = res.cookies[name]?.[0]?.value;
  if (!value) fail(`${res.request.url} answered ${res.status} without ${name}`);
  return value;
}

/** `POST /auth/login`, in a jar of its own so no earlier cookie trips the guest guard. */
export function signIn(account: Account, password: string): Session {
  const res = http.post(
    `${API}/auth/login`,
    JSON.stringify({ email: account.email, password }),
    {
      headers: { 'Content-Type': 'application/json' },
      jar: new http.CookieJar(),
      tags: { name: 'POST /auth/login', flow: 'setup' },
    },
  );
  if (res.status !== 200)
    fail(`sign-in for ${account.email}: ${res.status} ${res.body as string}`);
  return {
    userId: account.id,
    access: cookie(res, 'access_token'),
    refresh: cookie(res, 'refresh_token'),
    at: Date.now(),
  };
}

/**
 * The slots for `counts`, spread round-robin over the tenants, every account
 * signed in once. Ordered agents, then requesters, then live pairs.
 *
 * **No two slots share an account or a ticket.**
 * - A requester slot owns its requester's first ticket, and writes only there.
 * - A live slot is a free agent and a free requester of one tenant, and owns
 *   that requester's first ticket: its agent must stay the assignee.
 * - Every other workable ticket of a tenant is shared out round-robin among
 *   that tenant's agent slots, each agent working only its own.
 *
 * Otherwise one VU's agent could assign itself a ticket another VU's agent had
 * just taken, and that agent's reply would be refused, correctly, as no
 * longer the assignee's. Refuses rather than reuse an account or leave an
 * agent nothing to work.
 */
export function buildSlots(
  accounts: Accounts,
  counts: { agent: number; requester: number; live: number },
): Slot[] {
  const tenants = accounts.tenants.map((tenant) => ({
    tenant,
    agents: [...tenant.agents],
    requesters: tenant.requesters.filter((r) => r.ticketIds.length > 0),
    owned: new Set<string>(),
    agentSlots: [] as { agent: Account; tickets: Ticket[] }[],
  }));
  const ticketOf = (pool: (typeof tenants)[number], id: string): Ticket => {
    const ticket = pool.tenant.tickets.find((t) => t.id === id);
    if (!ticket) fail(`ticket ${id} is not in its tenant's workable set`);
    return ticket;
  };
  const short = (what: string): never =>
    fail(`the seed has too few ${what} for ${JSON.stringify(counts)}`);

  const agents = Array.from({ length: counts.agent }, (_, i) => {
    const pool = tenants[i % tenants.length];
    const agent = pool.agents.shift() ?? short('agents');
    const slot = { agent, tickets: [] as Ticket[] };
    pool.agentSlots.push(slot);
    return slot;
  });
  const requesters = Array.from({ length: counts.requester }, (_, i) => {
    const pool = tenants[i % tenants.length];
    const requester = pool.requesters.shift() ?? short('requesters');
    pool.owned.add(requester.ticketIds[0]);
    return { requester, ticketIds: [requester.ticketIds[0]] };
  });
  const live: { agent: Account; requester: Account; ticket: Ticket }[] = [];
  for (const pool of [...tenants].reverse()) {
    if (live.length === counts.live) break;
    if (pool.agents.length === 0 || pool.requesters.length === 0) continue;
    const requester = pool.requesters.shift() as Account & {
      ticketIds: string[];
    };
    pool.owned.add(requester.ticketIds[0]);
    live.push({
      agent: pool.agents.shift() as Account,
      requester,
      ticket: ticketOf(pool, requester.ticketIds[0]),
    });
  }
  if (live.length < counts.live) short('free agent-and-requester pairs');

  for (const pool of tenants) {
    if (pool.agentSlots.length === 0) continue;
    pool.tenant.tickets
      .filter((t) => !pool.owned.has(t.id))
      .forEach((ticket, n) =>
        pool.agentSlots[n % pool.agentSlots.length].tickets.push(ticket),
      );
  }

  const password = accounts.password;
  return [
    ...agents.map((slot): Slot => {
      if (slot.tickets.length === 0)
        fail(`agent ${slot.agent.email} has no ticket of its own`);
      return {
        role: 'agent',
        agent: signIn(slot.agent, password),
        tickets: slot.tickets,
      };
    }),
    ...requesters.map((slot): Slot => ({
      role: 'requester',
      requester: signIn(slot.requester, password),
      ticketIds: slot.ticketIds,
    })),
    ...live.map((slot): Slot => ({
      role: 'live',
      agent: signIn(slot.agent, password),
      requester: signIn(slot.requester, password),
      ticket: slot.ticket,
    })),
  ];
}

/** This VU's slot, kept across iterations so a refresh sticks. */
let mine: Slot | undefined;
export function mySlot(slots: Slot[]): Slot {
  mine ??= slots[exec.vu.idInTest - 1];
  if (!mine)
    fail(`no slot for VU ${exec.vu.idInTest}: setup signed in ${slots.length}`);
  return mine;
}

/** How long a failed refresh waits before the next try. */
const REFRESH_RETRY_MS = 60_000;

/**
 * A refreshed pair when this one is old enough, rotated in place.
 *
 * **Both cookies go, as a browser sends them.** The still-valid access cookie
 * is what keys the gateway's throttle to this account (`user:<id>`); with the
 * refresh cookie alone the bucket is the IP, and every VU on this one machine
 * would share the auth tier's 30 per 15 minutes. A failed refresh is logged
 * and tried again a minute later, not on every request.
 */
export function fresh(session: Session): Session {
  if (Date.now() - session.at < REFRESH_AFTER_MS) return session;
  const res = http.post(`${API}/auth/refresh`, null, {
    headers: {
      Cookie: `access_token=${session.access}; refresh_token=${session.refresh}`,
    },
    jar: new http.CookieJar(),
    tags: { name: 'POST /auth/refresh', flow: 'refresh' },
  });
  check(res, { 'refresh: 200': (r) => r.status === 200 });
  if (res.status === 200) {
    session.access = cookie(res, 'access_token');
    session.refresh = cookie(res, 'refresh_token');
    session.at = Date.now();
  } else {
    if (res.status === 429)
      rateLimited.add(1, { name: 'POST /auth/refresh', flow: 'refresh' });
    console.warn(
      `POST /auth/refresh: ${res.status} ${((res.body as string | null) ?? '').slice(0, 300)}`,
    );
    session.at = Date.now() - REFRESH_AFTER_MS + REFRESH_RETRY_MS;
  }
  return session;
}

/** Parameters for one request as `session`, named for its route and tagged with its flow. */
function params(
  session: Session,
  name: string,
  flow: string,
): RefinedParams<'text'> {
  return {
    headers: {
      Cookie: `access_token=${fresh(session).access}`,
      'Content-Type': 'application/json',
    },
    jar: new http.CookieJar(),
    tags: { name, flow },
  };
}

/** One API call, checked for its expected status, a 429 counted on its own. */
export function call(
  session: Session,
  method: 'GET' | 'POST',
  path: string,
  name: string,
  flow: string,
  body?: unknown,
): RefinedResponse<'text'> {
  const res = http.request(
    method,
    `${API}${path}`,
    body === undefined ? null : JSON.stringify(body),
    params(session, name, flow),
  );
  if (res.status === 429) rateLimited.add(1, { name, flow });
  if (res.status === 403) forbidden.add(1, { name, flow });
  else if (res.status >= 400) {
    // The status and the start of the body, so a failed check says why.
    console.warn(
      `${name} [${flow}]: ${res.status} ${(res.body ?? '').slice(0, 300)}`,
    );
  }
  check(res, { [`${name}: 2xx`]: (r) => r.status >= 200 && r.status < 300 });
  return res;
}

/** The envelope's `data`, from a response `call` checked. */
export function dataOf<T>(res: RefinedResponse<'text'>): T | undefined {
  try {
    return (JSON.parse(res.body) as { data?: T }).data;
  } catch {
    return undefined;
  }
}

/** A random member, k6 having no sampling of its own. */
export function any<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}
