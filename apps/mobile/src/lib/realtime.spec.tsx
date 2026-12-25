import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { usersControllerGetCurrentUserV1 } from '@synapsedesk/api-client';
import {
  LIVE_PAUSED_AFTER_MS,
  reconnectDelay,
} from '@synapsedesk/client-logic';
import {
  CONNECTION_REFUSED_CODES,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
} from '@synapsedesk/contracts';
import { useState } from 'react';
import {
  AccessibilityInfo,
  AppState,
  Text,
  type AppStateStatus,
} from 'react-native';
import { GATEWAY_URL } from './gateway';
import { RealtimeProvider, useRealtime, useRealtimeEvent } from './realtime';

/** The socket's handlers by event, as the provider registers them. */
const mockHandlers = new Map<string, (frame?: unknown) => void>();
/** The one socket `io` hands out, its calls recorded. */
const mockSocket = {
  on: (event: string, handler: (frame?: unknown) => void) =>
    mockHandlers.set(event, handler),
  off: jest.fn(),
  connect: jest.fn(),
  disconnect: jest.fn(),
  removeAllListeners: jest.fn(),
  active: true,
};
const mockIo = jest.fn();
jest.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => {
    mockIo(...args);
    return mockSocket;
  },
}));
const mockCheck = jest.fn();
jest.mock('./auth', () => ({ useAuth: () => ({ check: mockCheck }) }));
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  usersControllerGetCurrentUserV1: jest.fn(),
}));

const COUNT = ['/api/v1/notifications/unread-count'];
const TICKETS = ['/api/v1/tickets'];

/** The provider in a fresh cache, with invalidation recorded. */
async function renderProvider(children: React.ReactNode = null) {
  // No garbage-collection timer: a count set here would hold Jest open.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  const invalidate = jest
    .spyOn(queryClient, 'invalidateQueries')
    .mockResolvedValue();
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <RealtimeProvider>{children}</RealtimeProvider>
    </QueryClientProvider>,
  );
  // A key, or "feed" for the predicate that matches the notification feed.
  const keys = () =>
    invalidate.mock.calls.map(
      ([filters]) =>
        filters?.queryKey ??
        (filters?.predicate?.({
          queryKey: ['/api/v1/notifications', 'feed', {}],
        } as never)
          ? 'feed'
          : filters),
    );
  const count = () =>
    queryClient.getQueryData<{ data: { count: number; countedAt: string } }>(
      COUNT,
    )?.data;
  return { invalidate, keys, count, view };
}

beforeEach(() => {
  mockHandlers.clear();
  jest.clearAllMocks();
  // A failed row can leave queued answers behind; they'd reach the next row.
  jest.mocked(usersControllerGetCurrentUserV1).mockReset();
  mockSocket.active = true;
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/** The connection as the screens read it. */
function Status() {
  const { socket, ready, lost } = useRealtime();
  return <Text>{`socket:${Boolean(socket)} ready:${ready} lost:${lost}`}</Text>;
}

/** Fires the socket's handler for `event`. */
const fire = (event: string, frame?: unknown) =>
  act(() => mockHandlers.get(event)?.(frame));

/** Reconnect delays without jitter, the timers faked. */
function noJitter() {
  jest.useFakeTimers();
  jest.spyOn(Math, 'random').mockReturnValue(0);
}
const delay = (attempt: number) => reconnectDelay(attempt, () => 0);
/** Moves the faked clock inside `act`. */
const wait = (ms: number) => act(() => jest.advanceTimersByTime(ms));

/** The server refuses the socket with `code`, then closes it. */
async function refused(code: unknown) {
  await act(() =>
    mockHandlers.get(REALTIME_EVENTS.connectionRefused)?.({
      success: false,
      message: 'refused',
      data: { code },
    }),
  );
  await act(() => mockHandlers.get('disconnect')?.('io server disconnect'));
}

describe('RealtimeProvider', () => {
  it.each([
    REALTIME_EVENTS.notificationNew,
    REALTIME_EVENTS.notificationUpdated,
  ])(
    'refreshes the requests, the unread count and the feed on %s',
    async (event) => {
      const { keys } = await renderProvider();

      await act(() => mockHandlers.get(event)?.());
      expect(keys()).toEqual([TICKETS, COUNT, 'feed']);
    },
  );

  it('refreshes the count and the feed when it’s ready again after a drop, not the first time', async () => {
    const { keys } = await renderProvider();

    await fire(REALTIME_EVENTS.connectionReady);
    expect(keys()).toEqual([]);

    await fire('disconnect', 'transport close');
    await fire(REALTIME_EVENTS.connectionReady);
    expect(keys()).toEqual([COUNT, 'feed']);
  });

  it('takes the count notification:read carries, and refreshes the feed', async () => {
    const { keys, count } = await renderProvider();

    await act(() =>
      mockHandlers.get(REALTIME_EVENTS.notificationRead)?.({
        recipientId: 'u1',
        notificationIds: ['n1'],
        change: 'read',
        unreadCount: 4,
        countedAt: '2026-12-08T10:00:00.000000Z',
      }),
    );
    expect(count()).toEqual({
      count: 4,
      countedAt: '2026-12-08T10:00:00.000000Z',
    });
    expect(keys()).toEqual(['feed']);
  });

  it('takes the count notification:unread-count carries, and nothing else', async () => {
    const { keys, count } = await renderProvider();

    await act(() =>
      mockHandlers.get(REALTIME_EVENTS.notificationUnreadCount)?.({
        count: 2,
        countedAt: '2026-12-08T10:00:00.000000Z',
      }),
    );
    expect(count()).toEqual({
      count: 2,
      countedAt: '2026-12-08T10:00:00.000000Z',
    });
    expect(keys()).toEqual([]);
  });

  it('checks the session again when the organization is unavailable', async () => {
    await renderProvider();
    await refused(CONNECTION_REFUSED_CODES.organizationUnavailable);
    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(usersControllerGetCurrentUserV1).not.toHaveBeenCalled();
  });

  it('refreshes the cookies when unauthenticated', async () => {
    jest.mocked(usersControllerGetCurrentUserV1).mockResolvedValue({} as never);
    await renderProvider();
    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(usersControllerGetCurrentUserV1).toHaveBeenCalledTimes(1);
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('reads a code this build doesn’t know as none: it only reconnects later', async () => {
    await renderProvider();
    await refused('FROM_A_NEWER_SERVER');
    expect(mockCheck).not.toHaveBeenCalled();
    expect(usersControllerGetCurrentUserV1).not.toHaveBeenCalled();
  });

  it('opens one websocket-only socket to the realtime namespace, and connects it itself', async () => {
    await renderProvider();
    expect(mockIo).toHaveBeenCalledTimes(1);
    expect(mockIo).toHaveBeenCalledWith(
      `${GATEWAY_URL}${REALTIME_SOCKET.namespace}`,
      { transports: ['websocket'], autoConnect: false },
    );
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);
  });

  it.each([
    REALTIME_EVENTS.ticketCreated,
    REALTIME_EVENTS.ticketUpdated,
    REALTIME_EVENTS.ticketAssigned,
  ])('refreshes the requests on %s, and nothing else', async (event) => {
    const { keys } = await renderProvider();

    await fire(event);
    expect(keys()).toEqual([TICKETS]);
  });

  it('is ready once the server says so, and not after a drop', async () => {
    await renderProvider(<Status />);
    expect(
      screen.getByText('socket:true ready:false lost:false'),
    ).toBeOnTheScreen();

    await fire('disconnect', 'transport close');
    expect(
      screen.getByText('socket:true ready:false lost:false'),
    ).toBeOnTheScreen();

    await fire(REALTIME_EVENTS.connectionReady);
    expect(
      screen.getByText('socket:true ready:true lost:false'),
    ).toBeOnTheScreen();

    await fire('disconnect', 'transport close');
    expect(
      screen.getByText('socket:true ready:false lost:false'),
    ).toBeOnTheScreen();
  });

  describe('a dropped connection', () => {
    const LIVE = 'socket:true ready:true lost:false';
    const DOWN = 'socket:true ready:false lost:false';
    const LOST = 'socket:true ready:false lost:true';
    const said = () =>
      jest
        .mocked(AccessibilityInfo.announceForAccessibility)
        .mock.calls.map(([text]) => text);
    const drop = () => fire('disconnect', 'transport close');
    const home = AppState.currentState;
    let heard: (state: AppStateStatus) => void = () => undefined;
    /** The person leaves the app, or comes back to it. */
    const app = (state: AppStateStatus) =>
      act(() => {
        AppState.currentState = state;
        heard(state);
      });

    afterEach(() => {
      AppState.currentState = home;
    });
    beforeEach(() => {
      jest.useFakeTimers();
      AppState.currentState = 'active';
      jest
        .spyOn(AppState, 'addEventListener')
        .mockImplementation((event, listener) => {
          if (event === 'change') heard = listener;
          return { remove: () => (heard = () => undefined) };
        });
      jest
        .spyOn(AccessibilityInfo, 'announceForAccessibility')
        .mockImplementation(() => undefined);
    });

    it('says nothing when it is back within 2 seconds', async () => {
      await renderProvider(<Status />);
      await fire(REALTIME_EVENTS.connectionReady);
      await drop();
      await wait(1000);
      expect(screen.getByText(DOWN)).toBeOnTheScreen();
      await fire(REALTIME_EVENTS.connectionReady);
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(screen.getByText(LIVE)).toBeOnTheScreen();
      expect(said()).toEqual([]);
    });

    it('says so after 2 seconds, once however many reconnects fail, and stops at once when it is back', async () => {
      await renderProvider(<Status />);
      await fire(REALTIME_EVENTS.connectionReady);
      await drop();
      await wait(1500);
      // A reconnect that fails is the same drop.
      await drop();
      await fire('connect_error');
      await wait(499);
      expect(screen.getByText(DOWN)).toBeOnTheScreen();
      await wait(1);
      expect(screen.getByText(LOST)).toBeOnTheScreen();
      await drop();
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(said()).toEqual([
        'Live updates paused. Reconnecting… New messages will appear when you’re back online.',
      ]);

      await fire(REALTIME_EVENTS.connectionReady);
      expect(screen.getByText(LIVE)).toBeOnTheScreen();

      // The next one counts from its own start.
      await drop();
      await wait(LIVE_PAUSED_AFTER_MS - 1);
      expect(screen.getByText(DOWN)).toBeOnTheScreen();
      await wait(1);
      expect(screen.getByText(LOST)).toBeOnTheScreen();
      expect(said()).toHaveLength(2);
    });

    it('counts from the drop, not from a screen opened during it', async () => {
      function Screens() {
        const [opened, setOpened] = useState(0);
        return (
          <>
            <Text onPress={() => setOpened(opened + 1)}>Open another</Text>
            <Status key={opened} />
          </>
        );
      }
      const open = () => fireEvent.press(screen.getByText('Open another'));
      await renderProvider(<Screens />);
      await fire(REALTIME_EVENTS.connectionReady);
      await drop();
      await wait(1500);
      await open();
      expect(screen.getByText(DOWN)).toBeOnTheScreen();
      await wait(500);
      expect(screen.getByText(LOST)).toBeOnTheScreen();

      // One opened later says so from the start, and it isn't heard again.
      await open();
      expect(screen.getByText(LOST)).toBeOnTheScreen();
      expect(said()).toHaveLength(1);
    });

    it.each([
      ['just after the drop', 100],
      ['with its 2 seconds almost over', 1900],
    ])(
      'doesn’t count while the app is away, left %s: back online on return, it says nothing',
      async (_when, before) => {
        await renderProvider(<Status />);
        await fire(REALTIME_EVENTS.connectionReady);
        await drop();
        await wait(before);
        await app('background');
        await wait(LIVE_PAUSED_AFTER_MS * 5);
        expect(screen.getByText(DOWN)).toBeOnTheScreen();

        await app('active');
        await wait(LIVE_PAUSED_AFTER_MS - 1);
        expect(screen.getByText(DOWN)).toBeOnTheScreen();
        await fire(REALTIME_EVENTS.connectionReady);
        await wait(LIVE_PAUSED_AFTER_MS * 5);
        expect(screen.getByText(LIVE)).toBeOnTheScreen();
        expect(said()).toEqual([]);
      },
    );

    it('says so 2 seconds after the return when it is still down, a drop while away included', async () => {
      await renderProvider(<Status />);
      await fire(REALTIME_EVENTS.connectionReady);
      await app('background');
      await drop();
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(screen.getByText(DOWN)).toBeOnTheScreen();

      await app('active');
      await wait(LIVE_PAUSED_AFTER_MS);
      expect(screen.getByText(LOST)).toBeOnTheScreen();

      // Away and back during the same outage: still shown, and not heard again.
      await app('background');
      await app('active');
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(screen.getByText(LOST)).toBeOnTheScreen();
      expect(said()).toHaveLength(1);
    });

    it('says nothing on a return while it is live', async () => {
      await renderProvider(<Status />);
      await fire(REALTIME_EVENTS.connectionReady);
      await app('background');
      await app('active');
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(screen.getByText(LIVE)).toBeOnTheScreen();
      expect(said()).toEqual([]);
    });

    it('says nothing about one that was never live', async () => {
      await renderProvider(<Status />);
      await drop();
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(screen.getByText(DOWN)).toBeOnTheScreen();
      expect(said()).toEqual([]);
    });

    it('says nothing once the person signed out, a close reported late included', async () => {
      const { view } = await renderProvider(<Status />);
      await fire(REALTIME_EVENTS.connectionReady);
      await drop();
      await view.unmount();
      await app('active');
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(said()).toEqual([]);

      const again = await renderProvider(<Status />);
      await fire(REALTIME_EVENTS.connectionReady);
      await again.view.unmount();
      mockHandlers.get('disconnect')?.('io client disconnect');
      await wait(LIVE_PAUSED_AFTER_MS * 5);
      expect(said()).toEqual([]);
    });
  });

  it('reconnects a server close later, waiting longer each time, and from the start once ready', async () => {
    noJitter();
    await renderProvider();
    mockSocket.connect.mockClear();

    await fire('disconnect', 'io server disconnect');
    await wait(delay(0) - 1);
    expect(mockSocket.connect).not.toHaveBeenCalled();
    await wait(1);
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);

    await fire('disconnect', 'io server disconnect');
    await wait(delay(1) - 1);
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);
    await wait(1);
    expect(mockSocket.connect).toHaveBeenCalledTimes(2);

    await fire(REALTIME_EVENTS.connectionReady);
    await fire('disconnect', 'io server disconnect');
    await wait(delay(0));
    expect(mockSocket.connect).toHaveBeenCalledTimes(3);
  });

  it('leaves any other close to socket.io, which retries those itself', async () => {
    noJitter();
    await renderProvider();
    mockSocket.connect.mockClear();

    await fire('disconnect', 'transport close');
    await wait(delay(10));
    expect(mockSocket.connect).not.toHaveBeenCalled();
  });

  it('reconnects a failed transport later once socket.io has given up, and not while it retries', async () => {
    noJitter();
    await renderProvider();
    mockSocket.connect.mockClear();

    await fire('connect_error');
    await wait(delay(10));
    expect(mockSocket.connect).not.toHaveBeenCalled();

    mockSocket.active = false;
    await fire('connect_error');
    await wait(delay(0));
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);
  });

  it('reconnects at once after a cookie refresh, and only later on a second refusal', async () => {
    noJitter();
    jest.mocked(usersControllerGetCurrentUserV1).mockResolvedValue({} as never);
    await renderProvider();
    mockSocket.connect.mockClear();

    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);

    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(usersControllerGetCurrentUserV1).toHaveBeenCalledTimes(1);
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);
    await wait(delay(0));
    expect(mockSocket.connect).toHaveBeenCalledTimes(2);
  });

  it('refreshes the cookies again on a later refusal, once a connection came through', async () => {
    jest.mocked(usersControllerGetCurrentUserV1).mockResolvedValue({} as never);
    await renderProvider();

    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    await fire(REALTIME_EVENTS.connectionReady);
    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(usersControllerGetCurrentUserV1).toHaveBeenCalledTimes(2);
  });

  it('connects nothing when a cookie refresh ends after it went', async () => {
    let refreshed!: (value: unknown) => void;
    jest
      .mocked(usersControllerGetCurrentUserV1)
      .mockReturnValue(new Promise((done) => (refreshed = done)) as never);
    const { view } = await renderProvider();
    mockSocket.connect.mockClear();

    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    await view.unmount();
    await act(async () => {
      refreshed({});
      await Promise.resolve();
    });
    expect(mockSocket.connect).not.toHaveBeenCalled();
  });

  it('refreshes again on the next refusal, after the backoff, when a refresh got no answer', async () => {
    noJitter();
    jest
      .mocked(usersControllerGetCurrentUserV1)
      .mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValueOnce({} as never);
    await renderProvider();
    mockSocket.connect.mockClear();

    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(mockSocket.connect).not.toHaveBeenCalled();
    await wait(delay(0));
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);

    // Still expired, so refused again: refreshed again, and connected at once.
    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(usersControllerGetCurrentUserV1).toHaveBeenCalledTimes(2);
    expect(mockSocket.connect).toHaveBeenCalledTimes(2);
  });

  it('reconnects later when the cookie refresh fails', async () => {
    noJitter();
    jest
      .mocked(usersControllerGetCurrentUserV1)
      .mockRejectedValue(new Error('refresh failed'));
    await renderProvider();
    mockSocket.connect.mockClear();

    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(mockSocket.connect).not.toHaveBeenCalled();
    await wait(delay(0));
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);
  });

  it('reads a refusal without a payload as none: it only reconnects later', async () => {
    noJitter();
    await renderProvider();
    mockSocket.connect.mockClear();

    await fire(REALTIME_EVENTS.connectionRefused);
    await fire('disconnect', 'io server disconnect');
    expect(mockCheck).not.toHaveBeenCalled();
    await wait(delay(0));
    expect(mockSocket.connect).toHaveBeenCalledTimes(1);
  });

  it('closes the socket for good when it goes, a pending reconnect included', async () => {
    noJitter();
    const { view } = await renderProvider();
    await fire('disconnect', 'io server disconnect');
    mockSocket.connect.mockClear();

    await view.unmount();
    expect(mockSocket.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(mockSocket.disconnect).toHaveBeenCalledTimes(1);
    await wait(delay(10));
    // A close reported after it went starts nothing: no reconnect, no check.
    mockHandlers.get(REALTIME_EVENTS.connectionRefused)?.({
      data: { code: CONNECTION_REFUSED_CODES.organizationUnavailable },
    });
    mockHandlers.get('disconnect')?.('io server disconnect');
    await wait(delay(10));
    expect(mockSocket.connect).not.toHaveBeenCalled();
    expect(mockCheck).not.toHaveBeenCalled();
  });
});

describe('useRealtime', () => {
  it('outside the provider: no socket, not ready, not lost', async () => {
    await render(<Status />);
    expect(
      screen.getByText('socket:false ready:false lost:false'),
    ).toBeOnTheScreen();
  });
});

describe('useRealtimeEvent', () => {
  const handler = jest.fn();
  function Listener() {
    useRealtimeEvent(REALTIME_EVENTS.typing, handler);
    return null;
  }

  it('listens on the socket while mounted, and stops when it goes', async () => {
    const { view } = await renderProvider(<Listener />);
    expect(mockHandlers.get(REALTIME_EVENTS.typing)).toBe(handler);

    await view.unmount();
    expect(mockSocket.off).toHaveBeenCalledWith(
      REALTIME_EVENTS.typing,
      handler,
    );
  });

  it('does nothing without a socket', async () => {
    await render(<Listener />);
    expect(mockHandlers.has(REALTIME_EVENTS.typing)).toBe(false);
  });
});
