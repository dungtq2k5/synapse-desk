import {
  CONNECTION_REFUSED_CODES,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
  REFRESH_RETRY_DELAY_MS,
} from '@synapsedesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { announce } from '@/lib/toast';
import { fail, ok, stubApi } from '@/test/api';
import { lastSocket } from '@/test/socket';
import {
  RealtimeProvider,
  useRealtime,
  useRealtimeEvent,
} from './realtime-provider';

jest.mock('@/lib/toast', () => ({ announce: jest.fn() }));
jest.mock('socket.io-client', () => jest.requireActual('@/test/socket'));

function Status() {
  const { ready, lost } = useRealtime();
  return (
    <p>
      {ready ? 'Live' : 'Offline'}
      {lost && ', and says so'}
    </p>
  );
}

function Listener({ onTyping }: { onTyping: (frame: unknown) => void }) {
  useRealtimeEvent(REALTIME_EVENTS.typing, onTyping);
  return null;
}

const setup = (children: React.ReactNode = <Status />) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const tree = (inner: React.ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <RealtimeProvider>{inner}</RealtimeProvider>
    </QueryClientProvider>
  );
  const view = render(tree(children));
  return {
    unmount: view.unmount,
    rerender: (inner: React.ReactNode) => view.rerender(tree(inner)),
    socket: lastSocket(),
    invalidate,
  };
};

describe('the realtime provider', () => {
  let said: jest.Mock;
  beforeEach(() => {
    jest.spyOn(toast, 'info').mockImplementation(() => 'id');
    said = jest.mocked(announce).mockClear();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('opens one websocket on the gateway namespace, cookie-authenticated', () => {
    const { socket } = setup();

    expect(socket.url).toBe(REALTIME_SOCKET.namespace);
    expect(socket.options).toEqual({
      path: '/socket.io',
      transports: ['websocket'],
      withCredentials: true,
      autoConnect: false,
    });
    expect(socket.connects).toBe(1);
  });

  it('is ready only once the server says so, and not after a disconnect', () => {
    const { socket } = setup();
    expect(screen.getByText('Offline')).toBeInTheDocument();

    act(() => socket.receive(REALTIME_EVENTS.connectionReady));
    expect(screen.getByText('Live')).toBeInTheDocument();

    act(() => socket.receive('disconnect', 'transport close'));
    expect(screen.getByText('Offline')).toBeInTheDocument();
  });

  describe('a dropped connection', () => {
    const SAYS_SO = 'Offline, and says so';
    const wait = (ms: number) => act(() => jest.advanceTimersByTime(ms));
    const dropped = (children?: React.ReactNode) => {
      jest.useFakeTimers();
      const view = setup(children);
      act(() => view.socket.receive(REALTIME_EVENTS.connectionReady));
      act(() => view.socket.receive('disconnect', 'transport close'));
      return view;
    };

    it('**says nothing when it is back within 2 seconds**', () => {
      const { socket } = dropped();
      wait(1_000);
      expect(screen.getByText('Offline')).toBeInTheDocument();
      act(() => socket.receive(REALTIME_EVENTS.connectionReady));
      wait(10_000);

      expect(screen.getByText('Live')).toBeInTheDocument();
      expect(said).not.toHaveBeenCalled();
    });

    it('**says so after 2 seconds, once, and stops at once when it is back**', () => {
      const { socket } = dropped();
      wait(1_999);
      expect(screen.getByText('Offline')).toBeInTheDocument();
      wait(1);
      expect(screen.getByText(SAYS_SO)).toBeInTheDocument();
      // A reconnect that fails is the same drop.
      act(() => socket.receive('disconnect', 'transport close'));
      wait(10_000);
      expect(said.mock.calls).toEqual([
        [
          'Live updates paused. Reconnecting… New messages will appear when you’re back online.',
        ],
      ]);
      expect(toast.info).not.toHaveBeenCalled();

      act(() => socket.receive(REALTIME_EVENTS.connectionReady));
      expect(screen.getByText('Live')).toBeInTheDocument();

      // The next one counts from its own start.
      act(() => socket.receive('disconnect', 'transport close'));
      wait(1_999);
      expect(screen.getByText('Offline')).toBeInTheDocument();
      wait(1);
      expect(said).toHaveBeenCalledTimes(2);
    });

    it('**counts from the drop, not from the page opened during it**', () => {
      const { rerender } = dropped(<Status key="tickets" />);
      wait(1_500);
      rerender(<Status key="knowledge" />);
      expect(screen.getByText('Offline')).toBeInTheDocument();
      wait(500);
      expect(screen.getByText(SAYS_SO)).toBeInTheDocument();

      // One opened later says so from the start, and it isn't heard again.
      rerender(<Status key="ask" />);
      expect(screen.getByText(SAYS_SO)).toBeInTheDocument();
      expect(said).toHaveBeenCalledTimes(1);
    });

    it('says nothing about one that was never live', () => {
      jest.useFakeTimers();
      const { socket } = setup();
      act(() => socket.receive('disconnect', 'transport close'));
      wait(10_000);

      expect(screen.getByText('Offline')).toBeInTheDocument();
      expect(said).not.toHaveBeenCalled();
    });

    it('says nothing once the app is gone', () => {
      dropped().unmount();
      wait(10_000);
      expect(said).not.toHaveBeenCalled();
    });
  });

  /** The server's refusal: the code, then the disconnect it precedes. */
  const refuse = (socket: ReturnType<typeof lastSocket>, code?: string) => {
    socket.receive(REALTIME_EVENTS.connectionRefused, {
      success: false,
      message: 'Refused',
      data: code ? { code } : undefined,
    });
    socket.receive('disconnect', 'io server disconnect');
  };

  it('a run of RATE_LIMITED refusals reconnects at growing intervals, without asking for the session', () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const calls = stubApi({});
    const { socket } = setup();

    for (const wait of [1_000, 2_000, 4_000, 8_000]) {
      act(() => refuse(socket, CONNECTION_REFUSED_CODES.rateLimited));
      const before = socket.connects;
      act(() => jest.advanceTimersByTime(wait - 1));
      expect(socket.connects).toBe(before);
      act(() => jest.advanceTimersByTime(1));
      expect(socket.connects).toBe(before + 1);
    }
    expect(calls).toHaveLength(0);
  });

  it('UNAUTHENTICATED refreshes the session once and reconnects once; a second refusal waits', async () => {
    const calls = stubApi({ 'GET /api/v1/users/me': ok({}) });
    const { socket } = setup();

    act(() => refuse(socket, CONNECTION_REFUSED_CODES.unauthenticated));
    await waitFor(() => expect(socket.connects).toBe(2));
    expect(calls.map((call) => call.url)).toEqual(['/api/v1/users/me']);

    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    act(() => refuse(socket, CONNECTION_REFUSED_CODES.unauthenticated));
    expect(socket.connects).toBe(2);
    act(() => jest.advanceTimersByTime(1_000));
    expect(socket.connects).toBe(3);
    expect(calls).toHaveLength(1);
  });

  it('ORGANIZATION_UNAVAILABLE never reconnects, and reads the viewer again', () => {
    // A frozen or closed workspace: reconnecting can't help. The viewer's
    // status, read again, takes the shell to the frozen page.
    jest.useFakeTimers();
    const calls = stubApi({});
    const { socket, invalidate } = setup();

    act(() => refuse(socket, CONNECTION_REFUSED_CODES.organizationUnavailable));
    act(() => jest.advanceTimersByTime(60_000));

    expect(socket.connects).toBe(1);
    expect(calls).toHaveLength(0);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['/api/v1/users/me'],
    });
  });

  it('paused before an action that ends the session, a server close does nothing; resumed, it connects again', async () => {
    // Deleting the organization, signing out (everywhere): the answer closes
    // this socket from the server. Left reacting, the close re-reads
    // `/users/me`, whose 401 sends the page to sign-in ahead of the action's
    // own navigation.
    jest.useFakeTimers();
    const calls = stubApi({});
    function Handle() {
      const { pause, resume } = useRealtime();
      return (
        <>
          <button type="button" onClick={pause}>
            Pause
          </button>
          <button type="button" onClick={resume}>
            Resume
          </button>
        </>
      );
    }
    const { socket, invalidate } = setup(<Handle />);
    act(() => socket.receive(REALTIME_EVENTS.connectionReady, {}));

    act(() => screen.getByRole('button', { name: 'Pause' }).click());
    expect(socket.disconnects).toBe(1);
    for (const code of [
      CONNECTION_REFUSED_CODES.organizationUnavailable,
      CONNECTION_REFUSED_CODES.unauthenticated,
      undefined,
    ]) {
      act(() => refuse(socket, code));
    }
    act(() => socket.receive('connect_error'));
    act(() => jest.advanceTimersByTime(60_000));
    await act(async () => {});

    expect(socket.connects).toBe(1);
    expect(calls).toHaveLength(0);
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: ['/api/v1/users/me'],
    });
    expect(toast.info).not.toHaveBeenCalled();

    // The action failed: live again.
    act(() => screen.getByRole('button', { name: 'Resume' }).click());
    expect(socket.connects).toBe(2);
  });

  it('SERVICE_UNAVAILABLE waits and retries, without asking for the session', () => {
    // The organization's status couldn't be read: an outage, not a session.
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const calls = stubApi({});
    const { socket } = setup();

    act(() => refuse(socket, CONNECTION_REFUSED_CODES.serviceUnavailable));
    act(() => jest.advanceTimersByTime(999));
    expect(socket.connects).toBe(1);
    act(() => jest.advanceTimersByTime(1));

    expect(socket.connects).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it('being ready again resets the wait', () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    stubApi({});
    const { socket } = setup();

    act(() => refuse(socket, CONNECTION_REFUSED_CODES.rateLimited));
    act(() => jest.advanceTimersByTime(1_000));
    act(() => refuse(socket, CONNECTION_REFUSED_CODES.rateLimited));
    act(() => jest.advanceTimersByTime(2_000));
    expect(socket.connects).toBe(3);

    act(() => socket.receive(REALTIME_EVENTS.connectionReady));
    act(() => refuse(socket, CONNECTION_REFUSED_CODES.rateLimited));
    act(() => jest.advanceTimersByTime(1_000));
    expect(socket.connects).toBe(4);
  });

  it('a refusal with no code, or a failed transport, waits too', () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const calls = stubApi({});
    const { socket } = setup();

    act(() => refuse(socket));
    act(() => jest.advanceTimersByTime(999));
    expect(socket.connects).toBe(1);
    act(() => jest.advanceTimersByTime(1));
    expect(socket.connects).toBe(2);

    act(() => socket.receive('connect_error'));
    act(() => jest.advanceTimersByTime(2_000));
    expect(socket.connects).toBe(3);
    expect(calls).toHaveLength(0);
  });

  it('waits when the refresh fails', async () => {
    const calls = stubApi({ 'GET /api/v1/users/me': fail(500, 'Down') });
    const { socket } = setup();

    act(() => refuse(socket, CONNECTION_REFUSED_CODES.unauthenticated));
    await waitFor(() => expect(calls).toHaveLength(1));
    // Let the failed refresh settle before checking nothing reconnected yet.
    await act(() => Promise.resolve());
    expect(socket.connects).toBe(1);
  });

  it('a refresh that gets no answer reconnects later, and the next UNAUTHENTICATED refreshes again', async () => {
    jest.useFakeTimers();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    const calls = stubApi({
      'GET /api/v1/users/me': fail(401, 'Unauthorized'),
      'POST /api/v1/auth/refresh': fail(503, 'Down'),
    });
    const sessionReads = () =>
      calls.filter((call) => call.url === '/api/v1/users/me').length;
    const { socket } = setup();

    act(() => refuse(socket, CONNECTION_REFUSED_CODES.unauthenticated));
    // The refresh, its one retry, then the socket's own wait.
    await act(() => jest.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS));
    await act(() => jest.advanceTimersByTimeAsync(1_000));
    expect(socket.connects).toBe(2);
    expect(sessionReads()).toBe(1);

    // Still signed in, so the cookie may be good again: ask once more.
    act(() => refuse(socket, CONNECTION_REFUSED_CODES.unauthenticated));
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(sessionReads()).toBe(2);
  });

  it.each([
    REALTIME_EVENTS.ticketCreated,
    REALTIME_EVENTS.ticketUpdated,
    REALTIME_EVENTS.ticketAssigned,
    REALTIME_EVENTS.notificationNew,
    REALTIME_EVENTS.notificationUpdated,
  ])('refreshes the ticket lists on %s', (event) => {
    const { socket, invalidate } = setup();

    act(() => socket.receive(event, {}));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['/api/v1/tickets'] });
  });

  it('hands an event to its subscriber while it is mounted, and not after', () => {
    const onTyping = jest.fn();
    const { socket, rerender } = setup(<Listener onTyping={onTyping} />);

    act(() => socket.receive(REALTIME_EVENTS.typing, { data: 1 }));
    expect(onTyping).toHaveBeenCalledWith({ data: 1 });

    rerender(null);
    onTyping.mockClear();
    act(() => socket.receive(REALTIME_EVENTS.typing, { data: 2 }));
    expect(onTyping).not.toHaveBeenCalled();
  });

  it('closes the socket and drops its listeners on unmount', () => {
    const { socket, unmount } = setup();

    unmount();
    expect(socket.disconnects).toBe(1);
    expect(socket.listeners.size).toBe(0);
  });

  it('gives no socket outside the provider', () => {
    function Bare() {
      const { socket, ready } = useRealtime();
      return <p>{socket === null && !ready ? 'No socket' : 'Socket'}</p>;
    }
    render(<Bare />);
    expect(screen.getByText('No socket')).toBeInTheDocument();
  });
});
