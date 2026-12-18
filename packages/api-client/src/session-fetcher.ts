import { REFRESH_RETRY_DELAY_MS } from '@synapsedesk/contracts';
import { ApiError } from './api-error';
import type { Fetcher } from './fetcher';
import { SESSION_ROUTES } from './generated/session-routes';
import { readResponse } from './read-response';

const REFRESH_PATH = '/api/v1/auth/refresh';

/**
 * What a refresh came to: done, refused (the session is gone), or failed
 * without saying so (`retry` when no answer came: a network error, a 5xx, a
 * 429).
 */
type Refresh =
  | { kind: 'refreshed' }
  | { kind: 'refused' }
  | { kind: 'failed'; error: unknown; retry: boolean };

/** What differs between the clients that hold a session by cookie. */
export type SessionFetcherOptions = {
  /** Put before every path: `''` for the browser's same-origin calls. */
  baseUrl: string;
  /** `fetch`'s own: `same-origin` in the browser. */
  credentials: RequestCredentials;
  /**
   * Called once a refresh was refused (a 401: the session is gone), before
   * the call's 401 is thrown. Never on a refresh that got no answer.
   */
  onSignedOut: () => void;
  /**
   * Sent with every call, the refresh included, unless the call sets its own:
   * the app's `User-Agent`.
   */
  headers?: Record<string, string>;
};

/**
 * A fetcher that holds a cookie session: the browser's, and the mobile app's.
 *
 * On a 401 from a call the access cookie authorises (`needsSession`), it
 * refreshes **once** for every call waiting at that moment, then retries the
 * call once. A call sent before a refresh that has since finished just retries
 * (`generation`): a second refresh for one expiry would spend the refresh
 * token twice. A 401 from any other call (a sign-in leg) is returned as it is:
 * refreshing can't fix a wrong password.
 *
 * Only a refresh refused with a 401 signs out (`onSignedOut`). A refresh that
 * got no answer (a network error, a 5xx, a 429) is tried once more after
 * `REFRESH_RETRY_DELAY_MS`, inside the server's re-answer window, so a lost
 * answer gets the same successor; if that fails too, the call fails with its
 * error and the session stays. Waiting calls share the retry as well.
 *
 * Each fetcher keeps its own refresh state, so create one per client.
 *
 * @example
 * const appFetch = createSessionFetcher({
 *   baseUrl: 'http://localhost:3000',
 *   credentials: 'include',
 *   onSignedOut: () => router.replace('/sign-in'),
 * });
 */
export function createSessionFetcher({
  baseUrl,
  credentials,
  onSignedOut,
  headers,
}: SessionFetcherOptions): Fetcher {
  /** The refresh in flight, shared by every call that hits a 401 meanwhile. */
  let refreshing: Promise<Refresh> | null = null;
  /** How many refreshes have succeeded; a call notes it when sent. */
  let generation = 0;

  const send = (path: string, init: RequestInit): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      ...(headers && { headers: withDefaults(init.headers, headers) }),
      credentials,
    });

  const attempt = async (): Promise<Refresh> => {
    let response: Response;
    try {
      response = await send(REFRESH_PATH, { method: 'POST' });
    } catch (error) {
      return { kind: 'failed', error, retry: true };
    }
    if (response.ok) return { kind: 'refreshed' };
    if (response.status === 401) return { kind: 'refused' };
    return {
      kind: 'failed',
      error: await errorOf(response),
      retry: response.status >= 500 || response.status === 429,
    };
  };

  const refreshOnce = (): Promise<Refresh> => {
    refreshing ??= (async () => {
      let refresh = await attempt();
      if (refresh.kind === 'failed' && refresh.retry) {
        await new Promise((resolve) =>
          setTimeout(resolve, REFRESH_RETRY_DELAY_MS),
        );
        refresh = await attempt();
      }
      if (refresh.kind === 'refreshed') generation += 1;
      return refresh;
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  return async function sessionFetch<T>(
    path: string,
    init: RequestInit,
  ): Promise<T> {
    const sentAt = generation;
    let response = await send(path, init);
    if (response.status !== 401 || !needsSession(init.method ?? 'GET', path)) {
      return readResponse<T>(response);
    }

    if (generation !== sentAt) {
      // A refresh finished after this was sent: the cookie it carried is old.
      response = await send(path, init);
      if (response.status !== 401) return readResponse<T>(response);
    }

    const refresh = await refreshOnce();
    if (refresh.kind === 'refreshed') {
      return readResponse<T>(await send(path, init));
    }
    // No answer worth signing out over: the call fails, the session stays.
    if (refresh.kind === 'failed') throw refresh.error;

    onSignedOut();
    throw new ApiError(401, await bodyOf(response));
  };
}

/** A failed refresh's answer as the error its callers fail with. */
async function errorOf(response: Response): Promise<unknown> {
  try {
    await readResponse(response);
  } catch (error) {
    return error;
  }
  return new ApiError(response.status, null);
}

/** The call's headers, with each of `defaults` it doesn't set itself. */
function withDefaults(
  own: HeadersInit | undefined,
  defaults: Record<string, string>,
): Headers {
  const merged = new Headers(own);
  for (const [name, value] of Object.entries(defaults)) {
    if (!merged.has(name)) merged.set(name, value);
  }
  return merged;
}

/** Whether the document secures this call with the access cookie. */
export function needsSession(method: string, url: string): boolean {
  const path = url.split('?')[0];
  const verb = method.toUpperCase();
  return SESSION_ROUTES.some(
    ([routeMethod, pattern]) => routeMethod === verb && pattern.test(path),
  );
}

async function bodyOf(response: Response): Promise<unknown> {
  try {
    return await response.clone().json();
  } catch {
    return null;
  }
}
