import {
  ApiError,
  sessionsControllerRevokeAllTrustV1,
  sessionsControllerRevokeTrustV1,
  sessionsControllerRevokeV1,
  type SessionResponseDto,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { SessionsSection } from './sessions-section';

const mockList: { isPending: boolean; sessions: SessionResponseDto[] } = {
  isPending: false,
  sessions: [],
};
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  sessionsControllerRevokeAllTrustV1: jest.fn(),
  sessionsControllerRevokeTrustV1: jest.fn(),
  sessionsControllerRevokeV1: jest.fn(),
  // The hook calls its fetch inside the module, past any mock of it.
  useSessionsControllerListV1: () => ({
    isPending: mockList.isPending,
    data: mockList.isPending ? undefined : { data: mockList.sessions },
  }),
}));
// Each icon by its name, which its drawing doesn't say.
jest.mock('@/components/ui/icon', () => {
  const { View } =
    jest.requireActual<typeof import('react-native')>('react-native');
  return {
    Icon: ({ as }: { as: { displayName?: string } }) => (
      <View testID={`icon-${as.displayName}`} />
    ),
  };
});
const mockEverywhere = jest.fn();
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({ signOutEverywhere: mockEverywhere }),
}));

const revoke = jest.mocked(sessionsControllerRevokeV1);

const session = (over: Partial<SessionResponseDto>): SessionResponseDto => ({
  id: 'phone',
  deviceName: 'SynapseDesk app on Pixel 8',
  ipAddress: '198.51.100.7',
  userAgent: 'SynapseDesk app (Android 16; Pixel 8)',
  current: false,
  isTrusted: false,
  trustedUntil: null,
  expiresAt: '2026-12-16T12:00:00Z',
  createdAt: '2026-12-09T03:44:00Z',
  ...over,
});

const THIS = session({ id: 'this', current: true });
const MAYA = session({
  id: 'maya',
  deviceName: 'Maya’s iPhone',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
  isTrusted: true,
  trustedUntil: '2026-12-30T12:00:00Z',
});
const CURL = session({ id: 'curl', deviceName: null, userAgent: 'curl/8.5.0' });

/** Each test's cache, emptied after it so no query's timer outlives it. */
let queryClient: QueryClient | undefined;
afterEach(() => queryClient?.clear());
beforeEach(() => {
  jest.clearAllMocks();
  mockList.isPending = false;
  mockList.sessions = [THIS, MAYA, CURL];
});

async function renderSection() {
  queryClient = new QueryClient();
  await render(
    <QueryClientProvider client={queryClient}>
      <SessionsSection />
    </QueryClientProvider>,
  );
}

describe('SessionsSection', () => {
  it('shows the web’s skeleton, with no words, while the list loads', async () => {
    mockList.isPending = true;
    await renderSection();
    expect(screen.getByTestId('sessions-loading')).toBeOnTheScreen();
    expect(screen.queryByTestId('session')).toBeNull();
  });

  it('lists each session: this one marked and without Sign out, trust with its date', async () => {
    await renderSection();
    expect(screen.getAllByTestId('session')).toHaveLength(3);
    expect(screen.getByText('This device')).toBeOnTheScreen();
    expect(screen.getByText('Trusted until Dec 30, 2026')).toBeOnTheScreen();
    expect(
      screen.queryByLabelText('Sign out of SynapseDesk app on Pixel 8'),
    ).toBeNull();
    expect(
      screen.getByLabelText('Sign out of Maya’s iPhone'),
    ).toBeOnTheScreen();
    expect(
      screen.getByLabelText('Remove trust from Maya’s iPhone'),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('remove-all-trust')).toBeOnTheScreen();
  });

  it('draws each session’s device: a phone, a laptop, or anything else', async () => {
    mockList.sessions = [
      MAYA,
      session({ id: 'mac', userAgent: 'Mozilla/5.0 (Macintosh)' }),
      CURL,
    ];
    await renderSection();
    const sessions = screen.getAllByTestId('session');
    for (const [index, icon] of [
      'icon-Smartphone',
      'icon-Laptop',
      'icon-Monitor',
    ].entries())
      expect(within(sessions[index]).getByTestId(icon)).toBeOnTheScreen();
  });

  it('lets this session lose its trust, but not be signed out from here', async () => {
    mockList.sessions = [
      session({
        id: 'this',
        current: true,
        isTrusted: true,
        trustedUntil: '2026-12-30T12:00:00Z',
      }),
    ];
    await renderSection();
    expect(
      screen.getByLabelText('Remove trust from SynapseDesk app on Pixel 8'),
    ).toBeOnTheScreen();
    expect(
      screen.queryByLabelText('Sign out of SynapseDesk app on Pixel 8'),
    ).toBeNull();
  });

  it('offers no Remove all trusted devices when none is trusted', async () => {
    mockList.sessions = [THIS, CURL];
    await renderSection();
    expect(screen.queryByTestId('remove-all-trust')).toBeNull();
  });

  it('signs out another session', async () => {
    revoke.mockResolvedValue({} as never);
    await renderSection();
    await act(() =>
      fireEvent.press(screen.getByLabelText('Sign out of Browser')),
    );
    expect(revoke).toHaveBeenCalledWith('curl');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says why a sign-out failed under that session, in the server’s words', async () => {
    revoke.mockRejectedValue(
      new ApiError(404, { error: 'That session has already ended!' }),
    );
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    await renderSection();
    await act(() =>
      fireEvent.press(screen.getByLabelText('Sign out of Maya’s iPhone')),
    );
    expect(announce.mock.calls).toEqual([
      ['Couldn’t sign out that session'],
      ['That session has already ended!'],
    ]);
    const sessions = screen.getAllByTestId('session');
    expect(sessions[1]).toHaveTextContent(
      /Couldn’t sign out that session.*That session has already ended!/,
    );
    expect(sessions[2]).not.toHaveTextContent(/Couldn’t/);
  });

  it('says to check the connection when a failure has no message', async () => {
    jest
      .mocked(sessionsControllerRevokeTrustV1)
      .mockRejectedValue(new TypeError('Network request failed'));
    await renderSection();
    await act(() =>
      fireEvent.press(screen.getByLabelText('Remove trust from Maya’s iPhone')),
    );
    expect(screen.getByText('Couldn’t remove trust')).toBeOnTheScreen();
    expect(
      screen.getByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
  });

  it('removes every trusted device, saying so under the button when it fails', async () => {
    jest
      .mocked(sessionsControllerRevokeAllTrustV1)
      .mockRejectedValue(new ApiError(500, { error: 'Try again later.' }));
    await renderSection();
    await act(() => fireEvent.press(screen.getByTestId('remove-all-trust')));
    expect(sessionsControllerRevokeAllTrustV1).toHaveBeenCalled();
    expect(
      screen.getByText('Couldn’t remove trusted devices'),
    ).toBeOnTheScreen();
  });

  it('asks before signing out everywhere, then signs out everywhere', async () => {
    mockEverywhere.mockResolvedValue(undefined);
    await renderSection();
    await fireEvent.press(screen.getByTestId('sign-out-everywhere'));
    expect(screen.getByText('Sign out everywhere?')).toBeOnTheScreen();
    expect(mockEverywhere).not.toHaveBeenCalled();

    await act(() =>
      fireEvent.press(screen.getByTestId('confirm-sign-out-everywhere')),
    );
    expect(mockEverywhere).toHaveBeenCalledTimes(1);
  });

  it('stays, saying why, when signing out everywhere fails', async () => {
    mockEverywhere.mockRejectedValue(
      new ApiError(503, { error: 'The service is unavailable.' }),
    );
    await renderSection();
    await fireEvent.press(screen.getByTestId('sign-out-everywhere'));
    await act(() =>
      fireEvent.press(screen.getByTestId('confirm-sign-out-everywhere')),
    );
    expect(screen.queryByText('Sign out everywhere?')).toBeNull();
    expect(screen.getByText('Couldn’t sign out everywhere')).toBeOnTheScreen();
    expect(screen.getByText('The service is unavailable.')).toBeOnTheScreen();
    expect(screen.getByTestId('sign-out-everywhere')).toBeEnabled();
  });
});
