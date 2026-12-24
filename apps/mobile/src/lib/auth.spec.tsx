import {
  ApiError,
  authControllerLogoutAllV1,
  authControllerLogoutV1,
  usersControllerGetCurrentUserV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react-native';
import { useEffect } from 'react';
import { Text } from 'react-native';
import { AuthProvider, useAuth, type AuthState } from './auth';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  authControllerLogoutAllV1: jest.fn(),
  authControllerLogoutV1: jest.fn(),
  usersControllerGetCurrentUserV1: jest.fn(),
}));

const mockForget = jest.fn();
const mockDrop = jest.fn();
jest.mock('./push', () => ({
  forgetDevice: () => mockForget(),
  dropPushToken: () => mockDrop(),
}));

const mockEnded = new Set<() => void>();
jest.mock('./session', () => ({
  onSessionEnded: (listener: () => void) => {
    mockEnded.add(listener);
    return () => mockEnded.delete(listener);
  },
}));

const me = jest.mocked(usersControllerGetCurrentUserV1);

/** Shows the state as text: `status` and, signed out, the notice. */
const handle: {
  state?: AuthState;
  check?: () => Promise<void>;
  signedIn?: (warning?: string | null) => Promise<void>;
  dismissWarning?: () => void;
  signOut?: () => Promise<void>;
  signOutEverywhere?: () => Promise<void>;
  setUser?: (user: never) => void;
  refresh?: () => Promise<void>;
} = {};
function Probe() {
  const auth = useAuth();
  const { state, signOut, signOutEverywhere, setUser, refresh } = auth;
  useEffect(() => {
    handle.state = state;
    handle.check = auth.check;
    handle.signedIn = auth.signedIn;
    handle.dismissWarning = auth.dismissWarning;
    handle.signOut = signOut;
    handle.signOutEverywhere = signOutEverywhere;
    handle.setUser = setUser;
    handle.refresh = refresh;
  });
  return (
    <Text>
      {state.status}
      {state.status === 'signed-out' ? ` ${JSON.stringify(state.notice)}` : ''}
      {state.status === 'unreachable' ? ` ${state.message}` : ''}
      {state.status === 'signed-in' && state.me.user.fullName
        ? ` ${state.me.user.fullName}`
        : ''}
      {state.status === 'signed-in' && state.warning
        ? ` warning: ${state.warning}`
        : ''}
    </Text>
  );
}

let queryClient: QueryClient;

/** The provider over the probe, in a fresh cache. */
async function renderAuth() {
  queryClient = new QueryClient();
  await render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('AuthProvider', () => {
  it('is signed in when the cookie jar holds a session', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    await renderAuth();

    expect(await screen.findByText('signed-in')).toBeOnTheScreen();
  });

  it('is signed out, with no notice, on a 401 at launch', async () => {
    me.mockRejectedValue(new ApiError(401, null));
    await renderAuth();

    expect(await screen.findByText('signed-out null')).toBeOnTheScreen();
  });

  it('says to check the connection when no answer came, rather than signing out', async () => {
    me.mockRejectedValue(new TypeError('Network request failed'));
    await renderAuth();

    expect(
      await screen.findByText(
        'unreachable Check your connection and try again.',
      ),
    ).toBeOnTheScreen();
  });

  it('is unreachable, never signed out, on any failed answer but a 401', async () => {
    me.mockRejectedValue(new ApiError(500, null));
    await renderAuth();

    await screen.findByText(/^unreachable /);
    expect(handle.state).toMatchObject({ status: 'unreachable' });
  });

  it('is unreachable when the launch answer holds no one', async () => {
    me.mockResolvedValue({ success: true } as never);
    await renderAuth();

    expect(
      await screen.findByText(
        'unreachable Check your connection and try again.',
      ),
    ).toBeOnTheScreen();
  });

  it('is checking until the first answer, and checks again on demand', async () => {
    let answer!: (value: unknown) => void;
    me.mockReturnValue(new Promise((done) => (answer = done)) as never);
    await renderAuth();
    expect(screen.getByText('checking')).toBeOnTheScreen();
    await act(() => {
      answer({ success: true, data: { user: {} } });
    });
    await screen.findByText('signed-in');

    me.mockReturnValue(new Promise((done) => (answer = done)) as never);
    await act(() => void handle.check!());
    expect(screen.getByText('checking')).toBeOnTheScreen();
    await act(() => {
      answer(Promise.reject(new ApiError(401, null)));
    });
    expect(await screen.findByText('signed-out null')).toBeOnTheScreen();
  });

  it('keeps the sign-in warning until it’s dismissed', async () => {
    me.mockRejectedValue(new ApiError(401, null));
    await renderAuth();
    await screen.findByText('signed-out null');

    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    await act(() => handle.signedIn!('Your password expires in 3 days'));
    expect(
      screen.getByText('signed-in warning: Your password expires in 3 days'),
    ).toBeOnTheScreen();

    await act(() => handle.dismissWarning!());
    expect(screen.getByText('signed-in')).toBeOnTheScreen();
  });

  it('changes nothing signed out: no warning dismissed, no person taken or read', async () => {
    me.mockRejectedValue(new ApiError(401, null));
    await renderAuth();
    await screen.findByText('signed-out null');

    await act(() => handle.dismissWarning!());
    await act(() => handle.setUser!({ fullName: 'Priya Rao' } as never));
    me.mockResolvedValue({
      success: true,
      data: { user: { fullName: 'Priya Shah' } },
    } as never);
    await act(() => handle.refresh!());
    expect(handle.state).toEqual({ status: 'signed-out', notice: null });
  });

  it('refuses a refresh whose answer holds no one, staying as it was', async () => {
    me.mockResolvedValue({
      success: true,
      data: { user: { fullName: 'Priya Shah' } },
    } as never);
    await renderAuth();
    await screen.findByText('signed-in Priya Shah');

    me.mockResolvedValue({ success: true } as never);
    await act(() =>
      expect(handle.refresh!()).rejects.toThrow(
        'The current-user answer had no data',
      ),
    );
    expect(screen.getByText('signed-in Priya Shah')).toBeOnTheScreen();
  });

  it('keeps the state when the session ends while not signed in', async () => {
    me.mockRejectedValue(new TypeError('Network request failed'));
    await renderAuth();
    await screen.findByText('unreachable Check your connection and try again.');

    await act(() => mockEnded.forEach((listener) => listener()));

    expect(
      screen.getByText('unreachable Check your connection and try again.'),
    ).toBeOnTheScreen();
  });

  it('returns to sign-in with "session ended" when the session ends while signed in', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    await renderAuth();
    await screen.findByText('signed-in');

    await act(() => mockEnded.forEach((listener) => listener()));

    expect(screen.getByText('signed-out "session-ended"')).toBeOnTheScreen();
  });

  it('empties the server-state cache once signed out, so nothing outlives the session', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    await renderAuth();
    await screen.findByText('signed-in');
    queryClient.setQueryData(['/api/v1/tickets'], { items: ['mine'] });

    await act(() => mockEnded.forEach((listener) => listener()));

    expect(queryClient.getQueryData(['/api/v1/tickets'])).toBeUndefined();
  });

  it('keeps the server-state cache while signed in', async () => {
    let answer!: (value: unknown) => void;
    me.mockReturnValue(new Promise((done) => (answer = done)) as never);
    await renderAuth();
    queryClient.setQueryData(['/api/v1/tickets'], { items: ['mine'] });

    await act(() => {
      answer({ success: true, data: { user: {} } });
    });
    await screen.findByText('signed-in');

    expect(queryClient.getQueryData(['/api/v1/tickets'])).toEqual({
      items: ['mine'],
    });
    // A held query's garbage-collection timer would keep Jest running.
    queryClient.clear();
  });

  it('says one session ended everywhere when the answer gives no count', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    mockForget.mockResolvedValue(undefined);
    jest
      .mocked(authControllerLogoutAllV1)
      .mockResolvedValue({ success: true } as never);
    await renderAuth();
    await screen.findByText('signed-in');

    await act(() => handle.signOutEverywhere!());

    expect(screen.getByText('signed-out {"everywhere":1}')).toBeOnTheScreen();
  });

  it('removes this phone from pushes before ending the session', async () => {
    const order: string[] = [];
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    mockForget.mockImplementation(() => {
      order.push('forget');
      return Promise.resolve();
    });
    jest.mocked(authControllerLogoutV1).mockImplementation(() => {
      order.push('logout');
      return Promise.resolve({} as never);
    });
    await renderAuth();
    await screen.findByText('signed-in');

    await act(() => handle.signOut!());

    expect(order).toEqual(['forget', 'logout']);
    expect(screen.getByText('signed-out "signed-out"')).toBeOnTheScreen();
  });

  it('signs out everywhere after removing this phone, saying how many sessions ended', async () => {
    const order: string[] = [];
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    mockForget.mockImplementation(() => {
      order.push('forget');
      return Promise.resolve();
    });
    jest.mocked(authControllerLogoutAllV1).mockImplementation(() => {
      order.push('logout-all');
      return Promise.resolve({ data: { revokedSessionCount: 3 } } as never);
    });
    await renderAuth();
    await screen.findByText('signed-in');

    await act(() => handle.signOutEverywhere!());

    expect(order).toEqual(['forget', 'logout-all']);
    expect(screen.getByText('signed-out {"everywhere":3}')).toBeOnTheScreen();
  });

  it('stays signed in when signing out everywhere fails', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    mockForget.mockResolvedValue(undefined);
    jest
      .mocked(authControllerLogoutAllV1)
      .mockRejectedValue(new ApiError(500, null));
    await renderAuth();
    await screen.findByText('signed-in');

    await act(() =>
      expect(handle.signOutEverywhere!()).rejects.toMatchObject({
        status: 500,
      }),
    );
    expect(screen.getByText('signed-in')).toBeOnTheScreen();
  });

  it('deletes the phone’s FCM token when the session ends while signed in', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    await renderAuth();
    await screen.findByText('signed-in');
    mockDrop.mockClear();

    await act(() => mockEnded.forEach((listener) => listener()));

    expect(mockDrop).toHaveBeenCalledTimes(1);
  });

  it('deletes the phone’s FCM token when the session ended while the app was closed', async () => {
    me.mockRejectedValue(new ApiError(401, null));
    await renderAuth();
    mockDrop.mockClear();

    // The launch check's refresh fails, before any state is known.
    await act(() => mockEnded.forEach((listener) => listener()));

    expect(mockDrop).toHaveBeenCalledTimes(1);
  });

  it('takes the person an answer gave, and reads them again on refresh', async () => {
    me.mockResolvedValue({
      data: { user: { fullName: 'Priya Shah' } },
    } as never);
    await renderAuth();
    expect(await screen.findByText('signed-in Priya Shah')).toBeOnTheScreen();

    await act(() => handle.setUser?.({ fullName: 'Priya Rao' } as never));
    expect(screen.getByText('signed-in Priya Rao')).toBeOnTheScreen();

    me.mockResolvedValue({
      data: { user: { fullName: 'Priya Verified' } },
    } as never);
    await act(() => handle.refresh!());
    expect(screen.getByText('signed-in Priya Verified')).toBeOnTheScreen();
  });
});

describe('useAuth', () => {
  it('refuses to run outside AuthProvider', async () => {
    await expect(render(<Probe />)).rejects.toThrow(
      'useAuth is used outside AuthProvider',
    );
  });
});
