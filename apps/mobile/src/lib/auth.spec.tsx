import {
  ApiError,
  authControllerLogoutV1,
  usersControllerGetCurrentUserV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react-native';
import { useEffect } from 'react';
import { Text } from 'react-native';
import { AuthProvider, useAuth } from './auth';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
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
  signOut?: () => Promise<void>;
  setUser?: (user: never) => void;
  refresh?: () => Promise<void>;
} = {};
function Probe() {
  const { state, signOut, setUser, refresh } = useAuth();
  useEffect(() => {
    handle.signOut = signOut;
    handle.setUser = setUser;
    handle.refresh = refresh;
  });
  return (
    <Text>
      {state.status}
      {state.status === 'signed-out' ? ` ${String(state.notice)}` : ''}
      {state.status === 'unreachable' ? ` ${state.message}` : ''}
      {state.status === 'signed-in' && state.me.user.fullName
        ? ` ${state.me.user.fullName}`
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

  it('says the gateway is unreachable, with the error, rather than signing out', async () => {
    me.mockRejectedValue(new TypeError('Network request failed'));
    await renderAuth();

    expect(
      await screen.findByText('unreachable Network request failed'),
    ).toBeOnTheScreen();
  });

  it('returns to sign-in with "session ended" when the session ends while signed in', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    await renderAuth();
    await screen.findByText('signed-in');

    await act(() => mockEnded.forEach((listener) => listener()));

    expect(screen.getByText('signed-out session-ended')).toBeOnTheScreen();
  });

  it('empties the server-state cache once signed out, so nothing outlives the session', async () => {
    me.mockResolvedValue({ success: true, data: { user: {} } } as never);
    await renderAuth();
    await screen.findByText('signed-in');
    queryClient.setQueryData(['/api/v1/tickets'], { items: ['mine'] });

    await act(() => mockEnded.forEach((listener) => listener()));

    expect(queryClient.getQueryData(['/api/v1/tickets'])).toBeUndefined();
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
    expect(screen.getByText('signed-out signed-out')).toBeOnTheScreen();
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
