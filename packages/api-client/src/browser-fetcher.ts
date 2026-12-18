import { ApiError } from './api-error';
import { createSessionFetcher } from './session-fetcher';

export { needsSession } from './session-fetcher';

/**
 * The browser's session: same-origin, cookies only. A refresh refused with a
 * 401 sends the browser to `/login?next=…`, keeping where it was; one that got
 * no answer fails the call and keeps the session.
 */
const sessionFetch = createSessionFetcher({
  baseUrl: '',
  credentials: 'same-origin',
  onSignedOut: goToSignIn,
});

/**
 * The browser's fetcher: the session fetcher (one shared refresh on a 401,
 * `createSessionFetcher`), plus the organization-status event.
 *
 * @example
 * const tickets = await browserFetch<TicketsPage>('/api/v1/tickets', { method: 'GET' });
 */
export async function browserFetch<T>(
  url: string,
  init: RequestInit,
): Promise<T> {
  try {
    return await sessionFetch<T>(url, init);
  } catch (error) {
    announceStatus(error);
    throw error;
  }
}

/**
 * The event a refusal naming the organization's status raises on the window:
 * `detail` is the status. The one signal the app's shell listens to, so no
 * screen has to recognize a read-only or frozen refusal itself.
 */
export const ORGANIZATION_STATUS_EVENT = 'synapsedesk:organization-status';

function announceStatus(error: unknown): void {
  const status = error instanceof ApiError ? error.organizationStatus : null;
  if (status && typeof globalThis.dispatchEvent === 'function') {
    globalThis.dispatchEvent(
      new CustomEvent(ORGANIZATION_STATUS_EVENT, { detail: status }),
    );
  }
}

function goToSignIn(): void {
  const { pathname, search } = globalThis.location;
  globalThis.location.assign(
    `/login?next=${encodeURIComponent(pathname + search)}`,
  );
}
