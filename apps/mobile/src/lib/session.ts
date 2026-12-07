import {
  createSessionFetcher,
  setDefaultFetcher,
  type Fetcher,
} from '@synapsedesk/api-client';
import { Platform } from 'react-native';
import { GATEWAY_URL } from './gateway';

/** The session's state, kept on `globalThis` so it outlives a module re-run. */
type SessionHolder = {
  fetcher: Fetcher;
  signedOutListeners: Set<() => void>;
};

const KEY = Symbol.for('synapsedesk.session');

/**
 * The one session fetcher: the gateway's base URL, the cookie jar
 * (`credentials: 'include'`), and one shared refresh on a 401. A refresh that
 * fails tells every `onSessionEnded` listener.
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
 * Calls `listener` when the session ends on its own (a refresh failed);
 * returns the unsubscribe.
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
  const model = (Platform.constants as { Model?: unknown }).Model;
  return typeof model === 'string' && model !== ''
    ? `SynapseDesk app on ${model}`
    : 'SynapseDesk app on Android';
}
