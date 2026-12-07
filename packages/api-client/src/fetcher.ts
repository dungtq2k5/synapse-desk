import type { ApiError } from './api-error';
import { browserFetch } from './browser-fetcher';

/** Sends one request and returns its parsed 2xx body, or throws `ApiError`. */
export type Fetcher = <T>(url: string, init: RequestInit) => Promise<T>;

/**
 * A request's options: `fetch`'s own, plus the fetcher to send it with. The
 * default is the one `setDefaultFetcher` set, else the browser fetcher; the
 * web server's renderer passes its own, per call, so no state is shared
 * between requests.
 */
export type RequestOptions = RequestInit & { fetcher?: Fetcher };

let defaultFetcher: Fetcher | null = null;

/**
 * The fetcher every call without its own uses, set once at startup by a client
 * that isn't the browser (the mobile app). The web never calls it: on its Next
 * server it would be shared by every request.
 *
 * Setting the same fetcher again is a no-op, so a startup module that runs
 * twice (Expo's fast refresh, in development) doesn't throw.
 *
 * @throws Error when a different fetcher is already set, so two places that
 *   each set one can't race.
 * @example
 * setDefaultFetcher(createSessionFetcher({ baseUrl, credentials: 'include', onSignedOut }));
 */
export function setDefaultFetcher(fetcher: Fetcher): void {
  if (defaultFetcher === fetcher) return;
  if (defaultFetcher) {
    throw new Error(
      'A different default fetcher is already set; set it once, at startup.',
    );
  }
  defaultFetcher = fetcher;
}

/**
 * The one mutator every generated call goes through.
 *
 * @example
 * ticketsControllerListV1(params, { fetcher: serverFetcher });
 */
export const customFetch = <T>(
  url: string,
  options: RequestOptions = {},
): Promise<T> => {
  const { fetcher = defaultFetcher ?? browserFetch, ...init } = options;
  return fetcher<T>(url, init);
};

/**
 * What a generated call throws: `ApiError`, its `body` typed as the error
 * envelope the document declares for that status. Orval reads this name.
 */
export type ErrorType<Body> = ApiError & { body: Body };
