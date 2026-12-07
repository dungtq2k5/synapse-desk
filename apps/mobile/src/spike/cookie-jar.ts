import { REALTIME_EVENTS, REALTIME_SOCKET } from '@synapsedesk/contracts';
import { io } from 'socket.io-client';

/** One leg's outcome, in the order the legs ran. */
export type LegResult = { leg: string; ok: boolean; detail: string };

/** What the spike needs from the platform: `fetch`, and a socket that settles. */
export type SpikeDeps = {
  fetch: typeof fetch;
  /** Connects to the namespace and settles with the first of ready, refused or error. */
  handshake: (url: string) => Promise<string>;
};

/**
 * The socket's first word: `connection:ready`, `connection:refused`, or the
 * transport's error. WebSocket only, as the gateway allows; React Native's
 * WebSocket adds the cookie jar's cookies to the upgrade itself.
 */
export function socketHandshake(url: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = io(url, {
      transports: ['websocket'],
      reconnection: false,
      timeout: 10_000,
    });
    const settle = (outcome: string) => {
      socket.disconnect();
      resolve(outcome);
    };
    socket.on(REALTIME_EVENTS.connectionReady, () => settle('ready'));
    socket.on(REALTIME_EVENTS.connectionRefused, () => settle('refused'));
    socket.on('connect_error', (error: Error) =>
      settle(`connect_error: ${error.message}`),
    );
  });
}

/**
 * Proves the app can hold a session in React Native's cookie jar against the
 * gateway as it is, leg by leg, stopping at the first that fails:
 *
 * 1. **The jar sends the cookies:** sign in, then `GET /users/me` answers 200
 *    with the jar and 401 with `credentials: 'omit'`.
 * 2. **A refresh rotates them:** two refreshes in a row both answer 200, then
 *    `/users/me` does. The second sends the token the first set; had the jar
 *    kept the old one, its reuse would have revoked the session.
 * 3. **The socket handshake carries them:** the `/ws` namespace says
 *    `connection:ready`.
 * 4. **Logout empties the jar:** after `POST /auth/logout`, `/users/me` and a
 *    refresh answer 401, and the socket says `connection:refused`.
 *
 * @example
 * const results = await runCookieJarSpike('https://synapsedeskapp.com', email, password, { fetch, handshake: socketHandshake });
 */
export async function runCookieJarSpike(
  gateway: string,
  email: string,
  password: string,
  deps: SpikeDeps,
): Promise<LegResult[]> {
  const results: LegResult[] = [];
  const call = (method: string, path: string, init: RequestInit = {}) =>
    deps.fetch(`${gateway}/api/v1${path}`, {
      method,
      credentials: 'include',
      ...init,
      headers: { 'Content-Type': 'application/json', ...init.headers },
    });
  const statusOf = async (method: string, path: string, init?: RequestInit) =>
    (await call(method, path, init)).status;
  const leg = (name: string, ok: boolean, detail: string) => {
    results.push({ leg: name, ok, detail });
    return ok;
  };
  const wsUrl = `${gateway}${REALTIME_SOCKET.namespace}`;

  const login = await call('POST', '/auth/login', {
    body: JSON.stringify({ email, password }),
  });
  const outcome = login.ok
    ? (
        (await login.json()) as {
          data?: {
            requiresTwoFactor?: boolean;
            requiresTenantSelection?: boolean;
          };
        }
      ).data
    : undefined;
  if (
    !login.ok ||
    outcome?.requiresTwoFactor ||
    outcome?.requiresTenantSelection
  ) {
    leg(
      '1. the jar sends the cookies',
      false,
      `sign-in answered ${login.status} ${JSON.stringify(outcome ?? null)}; use an account with no second step`,
    );
    return results;
  }
  const withJar = await statusOf('GET', '/users/me');
  const withoutJar = await statusOf('GET', '/users/me', {
    credentials: 'omit',
  });
  if (
    !leg(
      '1. the jar sends the cookies',
      withJar === 200 && withoutJar === 401,
      `/users/me ${withJar} with the jar, ${withoutJar} without`,
    )
  ) {
    return results;
  }

  const first = await statusOf('POST', '/auth/refresh');
  const second = await statusOf('POST', '/auth/refresh');
  const after = await statusOf('GET', '/users/me');
  if (
    !leg(
      '2. a refresh rotates them',
      first === 200 && second === 200 && after === 200,
      `refresh ${first}, refresh ${second}, /users/me ${after}`,
    )
  ) {
    return results;
  }

  const ready = await deps.handshake(wsUrl);
  if (!leg('3. the socket handshake carries them', ready === 'ready', ready))
    return results;

  const logout = await statusOf('POST', '/auth/logout', { body: '{}' });
  const me = await statusOf('GET', '/users/me');
  const refresh = await statusOf('POST', '/auth/refresh');
  const socket = await deps.handshake(wsUrl);
  leg(
    '4. logout empties the jar',
    logout === 200 && me === 401 && refresh === 401 && socket === 'refused',
    `logout ${logout}, /users/me ${me}, refresh ${refresh}, socket ${socket}`,
  );
  return results;
}
