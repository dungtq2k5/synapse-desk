import { ApiError } from './api-error';
import type { Fetcher } from './fetcher';
import { SESSION_ROUTES } from './generated/session-routes';
import { readResponse } from './read-response';

const REFRESH_PATH = '/api/v1/auth/refresh';

/** What differs between the clients that hold a session by cookie. */
export type SessionFetcherOptions = {
  /** Put before every path: `''` for the browser's same-origin calls. */
  baseUrl: string;
  /** `fetch`'s own: `same-origin` in the browser. */
  credentials: RequestCredentials;
  /** Called once a refresh has failed, before the call's 401 is thrown. */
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
 * token twice, and reuse signs the session out. A refresh that fails calls
 * `onSignedOut`. A 401 from any other call (a sign-in leg) is returned as it
 * is: refreshing can't fix a wrong password.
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
  let refreshing: Promise<boolean> | null = null;
  /** How many refreshes have succeeded; a call notes it when sent. */
  let generation = 0;

  const send = (path: string, init: RequestInit): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      ...(headers && { headers: withDefaults(init.headers, headers) }),
      credentials,
    });

  const refreshOnce = (): Promise<boolean> => {
    refreshing ??= send(REFRESH_PATH, { method: 'POST' })
      .then((response) => {
        if (response.ok) generation += 1;
        return response.ok;
      })
      .catch(() => false)
      .finally(() => {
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

    if (await refreshOnce()) {
      return readResponse<T>(await send(path, init));
    }

    onSignedOut();
    throw new ApiError(401, await bodyOf(response));
  };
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
