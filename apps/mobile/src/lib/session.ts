import {
  createSessionFetcher,
  setDefaultFetcher,
  type Fetcher,
} from '@synapsedesk/api-client';
import { Platform } from 'react-native';
import { GATEWAY_URL } from './gateway';

/** What Android reports about the phone; either may be missing. */
const phone = () =>
  Platform.constants as { Release?: unknown; Model?: unknown };
const named = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/**
 * The `User-Agent` every call sends, naming Android so the sessions list
 * (the web's included) draws this session as a phone. React Native's own is
 * OkHttp's, which names no system.
 *
 * @example userAgent() // 'SynapseDesk app (Android 16; Pixel 8)'
 */
export function userAgent(): string {
  const release = named(phone().Release);
  const model = named(phone().Model);
  return `SynapseDesk app (Android${release ? ` ${release}` : ''}${model ? `; ${model}` : ''})`;
}

/** The session's state, kept on `globalThis` so it outlives a module re-run. */
type SessionHolder = {
  fetcher: Fetcher;
  signedOutListeners: Set<() => void>;
};

const KEY = Symbol.for('synapsedesk.session');

/**
 * The one session fetcher: the gateway's base URL, the cookie jar
 * (`credentials: 'include'`), the app's `User-Agent`, and one shared refresh
 * on a 401. A refresh the server refuses (a 401) tells every
 * `onSessionEnded` listener; one that gets no answer (a network error, a 5xx,
 * a 429) is tried again once and then fails the call, the session kept.
 *
 * Made once per JavaScript runtime. Fast refresh can run this module again;
 * the holder on `globalThis` hands back the same fetcher, which
 * `setDefaultFetcher` takes as a no-op, where a new one would throw.
 */
function holder(): SessionHolder {
  const scope = globalThis as { [KEY]?: SessionHolder };
  if (!scope[KEY]) {
    const signedOutListeners = new Set<() => void>();
    scope[KEY] = {
      signedOutListeners,
      fetcher: createSessionFetcher({
        baseUrl: GATEWAY_URL,
        credentials: 'include',
        onSignedOut: () => signedOutListeners.forEach((listener) => listener()),
        headers: { 'User-Agent': userAgent() },
      }),
    };
  }
  return scope[KEY];
}

const session = holder();
setDefaultFetcher(session.fetcher);

/** The fetcher every generated call uses. */
export const sessionFetcher = session.fetcher;

/**
 * Calls `listener` when the session ends on its own (the server refused a
 * refresh with a 401); returns the unsubscribe.
 *
 * @example useEffect(() => onSessionEnded(() => setStatus('signed-out')), []);
 */
export function onSessionEnded(listener: () => void): () => void {
  session.signedOutListeners.add(listener);
  return () => {
    session.signedOutListeners.delete(listener);
  };
}

/**
 * The label the sessions list shows for this device. A label only: the server
 * never trusts it.
 *
 * @example deviceName() // 'SynapseDesk app on Pixel 8'
 */
export function deviceName(): string {
  const model = named(phone().Model);
  return model ? `SynapseDesk app on ${model}` : 'SynapseDesk app on Android';
}
