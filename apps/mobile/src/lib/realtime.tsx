import {
  getNotificationsControllerUnreadCountV1QueryKey,
  usersControllerGetCurrentUserV1,
} from '@synapsedesk/api-client';
import {
  CONNECTION_REFUSED_CODES,
  connectionRefusedCodeOf,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
  type ConnectionRefusedCode,
  type ConnectionRefusedPayload,
  type NotificationReadPayload,
  type RealtimeEvent,
  type RealtimeFrame,
  type UnreadCountPayload,
} from '@synapsedesk/contracts';
import {
  LIVE_PAUSED,
  LIVE_PAUSED_AFTER_MS,
  reconnectDelay,
} from '@synapsedesk/client-logic';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { AccessibilityInfo, AppState } from 'react-native';
import { io, type Socket } from 'socket.io-client';
import { useAuth } from './auth';
import { GATEWAY_URL } from './gateway';
import { refetchLists, setCount } from './notifications';

type Realtime = {
  socket: Socket | null;
  /** The server said `connection:ready`: the socket may talk. */
  ready: boolean;
  /**
   * It was ready, and has been down for {@link LIVE_PAUSED_AFTER_MS} with the
   * app in front: "Live updates paused".
   */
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
  event: RealtimeEvent,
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
 * - **A drop is said once,** {@link LIVE_PAUSED_AFTER_MS} after it, or after the
 *   app is back in front: `lost` turns true, for the banner in each screen's
 *   header, and a screen reader is told.
 * - **Events update the query cache;** they aren't a second store. A ticket
 *   event refetches the ticket lists. A new or updated notification refetches
 *   them, the notifications and the unread count; one read elsewhere sets the
 *   count it carries and refetches the notifications; a recount sets the
 *   count. Ready again after a drop, the notifications and the count are
 *   refetched. A ticket's screen handles its own room.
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
  const [lost, setLost] = useState(false);

  useEffect(() => {
    let attempt = 0;
    let refreshed = false;
    let refusedFor: ConnectionRefusedCode | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let wasReady = false;
    // A drop, through every reconnect that fails after it.
    let drop: 'unsaid' | 'said' | null = null;
    let saysLost: ReturnType<typeof setTimeout> | undefined;

    // From the start on every return: a phone stops timers in the background,
    // so one that went on would end before the reconnect had its chance.
    const countLost = () => {
      clearTimeout(saysLost);
      if (drop !== 'unsaid' || AppState.currentState === 'background') return;
      saysLost = setTimeout(() => {
        drop = 'said';
        setLost(true);
        AccessibilityInfo.announceForAccessibility(
          `${LIVE_PAUSED.title}. ${LIVE_PAUSED.description}`,
        );
      }, LIVE_PAUSED_AFTER_MS);
    };
    const appState = AppState.addEventListener('change', countLost);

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
        // Refreshes on a 401. A refresh the server refuses ends the session;
        // one that got no answer leaves it, still expired.
        await usersControllerGetCurrentUserV1();
        if (!closed) socket.connect();
      } catch {
        // Unanswered: the next refusal refreshes again, after the backoff.
        refreshed = false;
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
      // Back after a drop: what arrived meanwhile was never announced.
      if (wasReady) {
        unread();
        refetchLists(queryClient);
      }
      wasReady = true;
      clearTimeout(saysLost);
      drop = null;
      setLost(false);
      setReady(true);
    });
    socket.on('disconnect', (reason) => {
      setReady(false);
      if (closed) return;
      if (wasReady && !drop) {
        drop = 'unsaid';
        countLost();
      }
      if (reason !== 'io server disconnect') return;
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
      (frame?: RealtimeFrame<ConnectionRefusedPayload>) => {
        // Only a code this build knows: a newer server's reads as none.
        refusedFor = connectionRefusedCodeOf(frame?.data?.code);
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
      (payload: UnreadCountPayload) =>
        setCount(queryClient, payload.count, payload.countedAt),
    );

    socket.connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      clearTimeout(saysLost);
      appState.remove();
      socket.removeAllListeners();
      socket.disconnect();
    };
  }, [socket, queryClient, check]);

  const value = useMemo(() => ({ socket, ready, lost }), [socket, ready, lost]);
  return (
    <RealtimeContext.Provider value={value}>
      {children}
    </RealtimeContext.Provider>
  );
}
