'use client';

import {
  browserFetch,
  getUsersControllerGetCurrentUserV1QueryKey,
} from '@synapsedesk/api-client';
import {
  CONNECTION_REFUSED_CODES,
  connectionRefusedCodeOf,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
  type ConnectionRefusedCode,
  type RealtimeEvent,
} from '@synapsedesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { io, type Socket } from 'socket.io-client';
import { toast } from 'sonner';

type Realtime = {
  socket: Socket | null;
  ready: boolean;
  /**
   * Closes the socket on purpose and keeps it closed: no reconnect, no
   * session re-read, no "Live updates paused". Called before an action that
   * ends the viewer's own session or workspace, whose answer closes the
   * socket from the server too; left reacting, that close re-reads
   * `/users/me`, the 401 navigates to sign-in, and it beats the action's own
   * navigation.
   */
  pause: () => void;
  /** Undoes {@link Realtime.pause}, for an action that failed. */
  resume: () => void;
};

const RealtimeContext = createContext<Realtime>({
  socket: null,
  ready: false,
  pause: () => undefined,
  resume: () => undefined,
});

/** The tab's socket, and whether the server has said it may talk yet. */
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

const LOST_TOAST = 'realtime-lost';

const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;

/**
 * How long to wait before reconnecting after the `attempt`th refusal in a row:
 * 1 s, doubling, up to 30 s, shortened by up to half at random so tabs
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
 * One Socket.IO connection per tab: the gateway's namespace
 * (`REALTIME_SOCKET.namespace`) on this origin's `/socket.io` path (the
 * Ingress, or the dev server's proxy, sends it to the gateway), websocket
 * only, authenticated by the same `access_token` cookie as REST.
 *
 * - **Nothing is emitted before `connection:ready`.** The transport is up
 *   before the server has checked the cookie and joined the identity rooms.
 * - **A refusal says why** (`connection:refused`, then the disconnect).
 *   `UNAUTHENTICATED`: a call through the browser fetcher refreshes the
 *   cookies (or goes to sign-in), then the socket reconnects once.
 *   `ORGANIZATION_UNAVAILABLE` (a frozen or closed workspace): no reconnect;
 *   `/users/me` is read again, as for an HTTP refusal naming the status, and
 *   the shell shows what HTTP shows. Anything else (`RATE_LIMITED`,
 *   `SERVICE_UNAVAILABLE`), or a second refusal in a row, waits
 *   {@link reconnectDelay} first, without asking for the session; being ready
 *   again resets the wait.
 * - **Events update the query cache;** they aren't a second store. What the
 *   list needs is invalidated here; a ticket's page handles its own room.
 */
export function RealtimeProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  // Built once, unconnected: the effect connects it. None while rendering
  // on the server, which has no socket to open.
  const [socket] = useState(() =>
    typeof window === 'undefined'
      ? null
      : io(REALTIME_SOCKET.namespace, {
          path: '/socket.io',
          transports: ['websocket'],
          withCredentials: true,
          autoConnect: false,
        }),
  );
  const [ready, setReady] = useState(false);
  const paused = useRef(false);

  useEffect(() => {
    if (!socket) return;
    let everReady = false;
    // The refusals since the socket was last ready: how long the next wait
    // is, and whether this run of them has already refreshed the session.
    let attempt = 0;
    let refreshed = false;
    let refusedFor: ConnectionRefusedCode | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const reconnectLater = () => {
      clearTimeout(retry);
      retry = setTimeout(() => {
        if (!paused.current) socket.connect();
      }, reconnectDelay(attempt));
      attempt += 1;
    };

    const reauthenticate = async () => {
      refreshed = true;
      try {
        // Refreshes on a 401; a refresh that fails navigates to sign-in.
        await browserFetch('/api/v1/users/me', { method: 'GET' });
        if (!paused.current) socket.connect();
      } catch {
        // Signed out, or offline.
        reconnectLater();
      }
    };

    const lists = () =>
      void queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] });

    socket.on(REALTIME_EVENTS.connectionReady, () => {
      everReady = true;
      attempt = 0;
      refreshed = false;
      toast.dismiss(LOST_TOAST);
      setReady(true);
    });
    socket.on('disconnect', (reason) => {
      setReady(false);
      // Closed on purpose (`pause`): nothing to tell, nothing to retry.
      if (paused.current) return;
      if (everReady) {
        toast.info('Live updates paused', {
          id: LOST_TOAST,
          description:
            'Reconnecting… New messages will appear when you’re back online.',
          duration: Infinity,
        });
      }
      // The server closed it, which socket.io never retries on its own.
      if (reason !== 'io server disconnect') return;
      const code = refusedFor;
      refusedFor = undefined;
      if (code === CONNECTION_REFUSED_CODES.organizationUnavailable) {
        // Reconnecting can't help. The viewer's status, read again, takes the
        // app to the frozen page, which unmounts this provider.
        void queryClient.invalidateQueries({
          queryKey: getUsersControllerGetCurrentUserV1QueryKey(),
        });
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
      (frame?: { data?: { code?: unknown } }) => {
        refusedFor = connectionRefusedCodeOf(frame?.data?.code);
      },
    );
    // The transport failed: socket.io retries on its own backoff while it's
    // still active, and only an inactive socket needs this one.
    socket.on('connect_error', () => {
      if (!socket.active && !paused.current) reconnectLater();
    });

    socket.on(REALTIME_EVENTS.ticketCreated, lists);
    socket.on(REALTIME_EVENTS.ticketUpdated, lists);
    socket.on(REALTIME_EVENTS.ticketAssigned, lists);
    // A reply to the viewer's ticket arrives as a notification, which is
    // what moves its unread count.
    socket.on(REALTIME_EVENTS.notificationNew, lists);
    socket.on(REALTIME_EVENTS.notificationUpdated, lists);

    socket.connect();
    return () => {
      clearTimeout(retry);
      socket.removeAllListeners();
      socket.disconnect();
      toast.dismiss(LOST_TOAST);
    };
  }, [socket, queryClient]);

  const value = useMemo(
    () => ({
      socket,
      ready,
      pause: () => {
        paused.current = true;
        socket?.disconnect();
      },
      resume: () => {
        paused.current = false;
        socket?.connect();
      },
    }),
    [socket, ready],
  );
  return (
    <RealtimeContext.Provider value={value}>
      {children}
    </RealtimeContext.Provider>
  );
}
