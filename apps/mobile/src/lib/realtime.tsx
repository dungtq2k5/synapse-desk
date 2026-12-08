import {
  getNotificationsControllerUnreadCountV1QueryKey,
  usersControllerGetCurrentUserV1,
} from '@synapsedesk/api-client';
import {
  CONNECTION_REFUSED_CODES,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
  type NotificationReadPayload,
} from '@synapsedesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { io, type Socket } from 'socket.io-client';
import { useAuth } from './auth';
import { GATEWAY_URL } from './gateway';
import { refetchLists, setCount } from './notifications';

type Realtime = {
  socket: Socket | null;
  /** The server said `connection:ready`: the socket may talk. */
  ready: boolean;
  /** It was ready once and isn't now: "Live updates paused". */
  lost: boolean;
};

const RealtimeContext = createContext<Realtime>({
  socket: null,
  ready: false,
  lost: false,
});

/** The app's socket, and whether the server has said it may talk yet. */
export function useRealtime(): Realtime {
  return useContext(RealtimeContext);
}

/**
 * Subscribes to one server event while mounted.
 *
 * @example useRealtimeEvent(REALTIME_EVENTS.typing, (frame) => …);
 */
export function useRealtimeEvent<T>(
  event: string,
  handler: (frame: T) => void,
): void {
  const { socket } = useRealtime();
  useEffect(() => {
    if (!socket) return;
    socket.on(event, handler);
    return () => {
      socket.off(event, handler);
    };
  }, [socket, event, handler]);
}

const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;

/**
 * How long to wait before reconnecting after the `attempt`th refusal in a row:
 * 1 s, doubling, up to 30 s, shortened by up to half at random so devices
 * refused together don't come back together.
 *
 * @example reconnectDelay(2, () => 0) // 4000
 */
export function reconnectDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const delay = Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** attempt);
  return delay - delay * 0.5 * random();
}

/**
 * One Socket.IO connection while signed in: the gateway's namespace, WebSocket
 * only, authenticated by the cookie jar's access cookie, which React Native
 * adds to the upgrade.
 *
 * - **Nothing is emitted before `connection:ready`.** The transport is up
 *   before the server has checked the cookie and joined the identity rooms.
 * - **A refusal says why** (`connection:refused`, then the disconnect).
 *   `UNAUTHENTICATED`: `GET /users/me` through the session fetcher refreshes
 *   the cookies (or ends the session), then the socket reconnects once.
 *   `ORGANIZATION_UNAVAILABLE`: no reconnect; the session is checked again,
 *   which shows what the gateway says.
 *   Anything else, or a second refusal in a row, waits {@link reconnectDelay}.
 * - **Events update the query cache;** they aren't a second store. A ticket
 *   event refetches the ticket lists. A new or updated notification refetches
 *   them, the notifications and the unread count; one read elsewhere sets the
 *   count it carries and refetches the notifications; a recount sets the
 *   count. A ticket's screen handles its own room.
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { check } = useAuth();
  const [socket] = useState(() =>
    io(`${GATEWAY_URL}${REALTIME_SOCKET.namespace}`, {
      transports: ['websocket'],
      autoConnect: false,
    }),
  );
  const [ready, setReady] = useState(false);
  const [everReady, setEverReady] = useState(false);

  useEffect(() => {
    let attempt = 0;
    let refreshed = false;
    let refusedFor: string | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const reconnectLater = () => {
      clearTimeout(retry);
      retry = setTimeout(() => {
        if (!closed) socket.connect();
      }, reconnectDelay(attempt));
      attempt += 1;
    };

    const reauthenticate = async () => {
      refreshed = true;
      try {
        // Refreshes on a 401; a refresh that fails ends the session.
        await usersControllerGetCurrentUserV1();
        if (!closed) socket.connect();
      } catch {
        reconnectLater();
      }
    };

    const lists = () =>
      void queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] });
    const unread = () =>
      void queryClient.invalidateQueries({
        queryKey: getNotificationsControllerUnreadCountV1QueryKey(),
      });
    const arrived = () => {
      lists();
      unread();
      refetchLists(queryClient);
    };

    socket.on(REALTIME_EVENTS.connectionReady, () => {
      attempt = 0;
      refreshed = false;
      setEverReady(true);
      setReady(true);
    });
    socket.on('disconnect', (reason) => {
      setReady(false);
      if (closed || reason !== 'io server disconnect') return;
      // The server closed it, which socket.io never retries on its own.
      const code = refusedFor;
      refusedFor = undefined;
      if (code === CONNECTION_REFUSED_CODES.organizationUnavailable) {
        void check();
      } else if (
        code === CONNECTION_REFUSED_CODES.unauthenticated &&
        !refreshed
      ) {
        void reauthenticate();
      } else {
        reconnectLater();
      }
    });
    socket.on(
      REALTIME_EVENTS.connectionRefused,
      (frame?: { data?: { code?: string } }) => {
        refusedFor = frame?.data?.code;
      },
    );
    // The transport failed: socket.io retries on its own while still active.
    socket.on('connect_error', () => {
      if (!socket.active && !closed) reconnectLater();
    });

    socket.on(REALTIME_EVENTS.ticketCreated, lists);
    socket.on(REALTIME_EVENTS.ticketUpdated, lists);
    socket.on(REALTIME_EVENTS.ticketAssigned, lists);
    // A reply to the viewer's ticket arrives as a notification, which is
    // what moves the ticket's unread count and the navigation bar's.
    socket.on(REALTIME_EVENTS.notificationNew, arrived);
    socket.on(REALTIME_EVENTS.notificationUpdated, arrived);
    // Read or archived on this phone or another: the count it carries.
    socket.on(
      REALTIME_EVENTS.notificationRead,
      (payload: NotificationReadPayload) => {
        setCount(queryClient, payload.unreadCount, payload.countedAt);
        refetchLists(queryClient);
      },
    );
    socket.on(
      REALTIME_EVENTS.notificationUnreadCount,
      (payload: { count: number; countedAt?: string }) =>
        setCount(queryClient, payload.count, payload.countedAt),
    );

    socket.connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [socket, queryClient, check]);

  const value = useMemo(
    () => ({ socket, ready, lost: everReady && !ready }),
    [socket, ready, everReady],
  );
  return (
    <RealtimeContext.Provider value={value}>
      {children}
    </RealtimeContext.Provider>
  );
}
