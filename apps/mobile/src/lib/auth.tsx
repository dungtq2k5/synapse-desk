import {
  ApiError,
  authControllerLogoutAllV1,
  authControllerLogoutV1,
  usersControllerGetCurrentUserV1,
  type CurrentUserResponseDto,
  type UserResponseDto,
} from '@synapsedesk/api-client';
import { serverMessage } from '@synapsedesk/client-logic';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { dropPushToken, forgetDevice } from './push';
import { onSessionEnded } from './session';

/** Why the sign-in screen is showing, said above the form. */
export type SignInNotice =
  | 'session-ended'
  | 'signed-out'
  /** Signed out everywhere, ending this many sessions. */
  | { everywhere: number }
  | null;

/** Where the person is: checked once at launch, then moved by sign-in and sign-out. */
export type AuthState =
  | { status: 'checking' }
  /** The launch check got no answer from the gateway. */
  | { status: 'unreachable'; message: string }
  | { status: 'signed-out'; notice: SignInNotice }
  | {
      status: 'signed-in';
      me: CurrentUserResponseDto;
      /** A two-step sign-in's warning (few backup codes left), until dismissed. */
      warning: string | null;
    };

type Auth = {
  state: AuthState;
  /** Asks the gateway who is signed in, as at launch. */
  check: () => Promise<void>;
  /** A sign-in leg finished: loads who signed in, keeping its warning. */
  signedIn: (warning?: string | null) => Promise<void>;
  /**
   * Removes this phone from the person's pushes (never blocking: see
   * `forgetDevice`), then ends the session on the gateway. Throws when the
   * logout fails, leaving the person signed in.
   */
  signOut: () => Promise<void>;
  /**
   * As `signOut`, but ends every session of the person's, this one included,
   * and says how many ended. Throws when the call fails, leaving the person
   * signed in.
   */
  signOutEverywhere: () => Promise<void>;
  dismissWarning: () => void;
  /** The signed-in person as an answer just gave them (a profile save, a photo). */
  setUser: (user: UserResponseDto) => void;
  /** Reads the signed-in person again (after a change no answer carries). */
  refresh: () => Promise<void>;
};

const AuthContext = createContext<Auth | null>(null);

/**
 * Holds the person's session state for the app. At launch it asks
 * `GET /users/me` with whatever the cookie jar holds: a user is signed in, a
 * 401 is signed out, anything else is "unreachable" (with the error), never
 * a silent sign-out. A session that ends on its own (a refresh refused) while
 * signed in returns to sign-in with "Your session ended"; at any time, it
 * deletes the phone's FCM token, so the last person's pushes stop arriving
 * though their row can't be removed. Signed out, for
 * any reason, the server-state cache is emptied: nothing one person's session
 * read outlives it.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'checking' });
  const queryClient = useQueryClient();

  useEffect(() => {
    if (state.status === 'signed-out') queryClient.clear();
  }, [state.status, queryClient]);

  const check = useCallback(async () => {
    setState({ status: 'checking' });
    setState(await whoIsSignedIn(null));
  }, []);

  useEffect(() => {
    void whoIsSignedIn(null).then(setState);
  }, []);

  useEffect(
    () =>
      onSessionEnded(() => {
        void dropPushToken();
        setState((current) =>
          current.status === 'signed-in'
            ? { status: 'signed-out', notice: 'session-ended' }
            : current,
        );
      }),
    [],
  );

  const auth = useMemo<Auth>(
    () => ({
      state,
      check,
      signedIn: async (warning = null) =>
        setState(await whoIsSignedIn(warning)),
      signOut: async () => {
        // While the session can still say whose phone this is.
        await forgetDevice();
        await authControllerLogoutV1({});
        setState({ status: 'signed-out', notice: 'signed-out' });
      },
      signOutEverywhere: async () => {
        await forgetDevice();
        const answer = await authControllerLogoutAllV1();
        setState({
          status: 'signed-out',
          notice: { everywhere: answer.data?.revokedSessionCount ?? 1 },
        });
      },
      dismissWarning: () =>
        setState((current) =>
          current.status === 'signed-in'
            ? { ...current, warning: null }
            : current,
        ),
      setUser: (user) =>
        setState((current) =>
          current.status === 'signed-in'
            ? { ...current, me: { ...current.me, user } }
            : current,
        ),
      refresh: async () => {
        const answer = await usersControllerGetCurrentUserV1();
        if (!answer.data)
          throw new Error('The current-user answer had no data');
        const me = answer.data;
        setState((current) =>
          current.status === 'signed-in' ? { ...current, me } : current,
        );
      },
    }),
    [state, check],
  );

  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>;
}

/**
 * Who the cookie jar's session belongs to: signed in (keeping `warning`), signed
 * out on a 401, or unreachable for anything else, with what to tell the person.
 */
async function whoIsSignedIn(warning: string | null): Promise<AuthState> {
  try {
    const answer = await usersControllerGetCurrentUserV1();
    if (!answer.data) throw new Error('The current-user answer had no data');
    return { status: 'signed-in', me: answer.data, warning };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return { status: 'signed-out', notice: null };
    }
    return { status: 'unreachable', message: serverMessage(error) };
  }
}

/** The session state and its actions; only inside `AuthProvider`. */
export function useAuth(): Auth {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error('useAuth is used outside AuthProvider');
  return auth;
}
