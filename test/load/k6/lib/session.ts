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

// A 429 isn't a failed request in `http_req_failed`; `rate_limited` counts it.
http.setResponseCallback(http.expectedStatuses({ min: 200, max: 399 }, 429));

type Account = { id: string; email: string };

/** The seed's accounts file (`test/load/seed.ts`). */
export type Accounts = {
  password: string;
  tenants: {
    organizationId: string;
    agents: Account[];
    requesters: (Account & { ticketIds: string[] })[];
    tickets: { id: string; departmentId: string; requesterId: string }[];
  }[];
};

export type Session = {
  userId: string;
  access: string;
  refresh: string;
  /** When the pair was issued, in ms. */
  at: number;
};

export type Slot = {
  agent: Session;
  requester: Session;
  requesterTicketIds: string[];
  tickets: Accounts['tenants'][number]['tickets'];
};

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
 * `count` slots, tenant by tenant: slot `i` takes tenant `i % T` and that
 * tenant's `floor(i / T)`th agent and requester. Refuses rather than reuse an
 * account.
 */
export function signInSlots(accounts: Accounts, count: number): Slot[] {
  const tenants = accounts.tenants;
  const slots: Slot[] = [];
  for (let i = 0; i < count; i++) {
    const tenant = tenants[i % tenants.length];
    const k = Math.floor(i / tenants.length);
    const agent = tenant.agents[k];
    const requester = tenant.requesters[k];
    if (!agent || !requester) {
      fail(
        `${count} VUs need more distinct accounts than the seed holds (${tenants.length} tenants)`,
      );
    }
    slots.push({
      agent: signIn(agent, accounts.password),
      requester: signIn(requester, accounts.password),
      requesterTicketIds: requester.ticketIds,
      tickets: tenant.tickets,
    });
  }
  return slots;
}

/** This VU's slot, kept across iterations so a refresh sticks. */
let mine: Slot | undefined;
export function mySlot(slots: Slot[]): Slot {
  mine ??= slots[exec.vu.idInTest - 1];
  if (!mine)
    fail(`no slot for VU ${exec.vu.idInTest}: setup signed in ${slots.length}`);
  return mine;
}

/** A refreshed pair when this one is old enough, rotated in place. */
export function fresh(session: Session): Session {
  if (Date.now() - session.at < REFRESH_AFTER_MS) return session;
  const res = http.post(`${API}/auth/refresh`, null, {
    headers: { Cookie: `refresh_token=${session.refresh}` },
    jar: new http.CookieJar(),
    tags: { name: 'POST /auth/refresh', flow: 'refresh' },
  });
  check(res, { 'refresh: 200': (r) => r.status === 200 });
  if (res.status === 200) {
    session.access = cookie(res, 'access_token');
    session.refresh = cookie(res, 'refresh_token');
    session.at = Date.now();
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
