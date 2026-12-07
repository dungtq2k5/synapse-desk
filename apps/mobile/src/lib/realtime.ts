import { REALTIME_EVENTS, REALTIME_SOCKET } from '@synapsedesk/contracts';
import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { GATEWAY_URL } from './gateway';

/** Where the socket is: connecting, ready, refused by the gateway, or failed. */
export type RealtimeStatus = 'connecting' | 'ready' | 'refused' | 'failed';

/**
 * The realtime socket's status while the caller is mounted: WebSocket only, as
 * the gateway allows, authenticated by the cookie jar's access cookie, which
 * React Native adds to the upgrade. Reconnects as `socket.io-client` does.
 *
 * @example const status = useRealtimeStatus(); // 'ready' once the gateway says connection:ready
 */
export function useRealtimeStatus(): RealtimeStatus {
  const [status, setStatus] = useState<RealtimeStatus>('connecting');

  useEffect(() => {
    const socket = io(`${GATEWAY_URL}${REALTIME_SOCKET.namespace}`, {
      transports: ['websocket'],
    });
    socket.on(REALTIME_EVENTS.connectionReady, () => setStatus('ready'));
    socket.on(REALTIME_EVENTS.connectionRefused, () => setStatus('refused'));
    socket.on('connect_error', () => setStatus('failed'));
    socket.on('disconnect', () => setStatus('connecting'));
    return () => {
      socket.disconnect();
    };
  }, []);

  return status;
}
