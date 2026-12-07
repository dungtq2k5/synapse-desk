import {
  ApiError,
  usersControllerGetCurrentUserV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';
import { AuthProvider, useAuth } from './auth';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  usersControllerGetCurrentUserV1: jest.fn(),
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
function Probe() {
  const { state } = useAuth();
  return (
    <Text>
      {state.status}
      {state.status === 'signed-out' ? ` ${String(state.notice)}` : ''}
      {state.status === 'unreachable' ? ` ${state.message}` : ''}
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
});
