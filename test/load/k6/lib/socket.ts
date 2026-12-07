/**
 * Socket.IO over k6's raw WebSocket: Engine.IO v4 framing by hand, enough for
 * the gateway's `/ws` namespace.
 *
 * - `0{…}` is Engine.IO's open: answered with `40/ws,`, the namespace CONNECT.
 * - `2` is the server's ping, answered with `3`.
 * - `42/ws,["name",payload]` is an event, both ways.
 *
 * The gateway reads only the `access_token` cookie on the upgrade. A refused
 * socket still connects to the namespace, then gets `connection:refused` and is
 * closed, so a socket counts as open on `connection:ready` only.
 */

import { type MessageEvent, WebSocket } from 'k6/websockets';
import type { Session } from './session.ts';

const URL = `${__ENV.BASE_URL.replace(/^http/, 'ws')}/socket.io/?EIO=4&transport=websocket`;
const NAMESPACE = '/ws';

export type Live = {
  socket: WebSocket;
  /** Sends one event on `/ws`. */
  emit: (name: string, payload: unknown) => void;
};

/**
 * Opens `session`'s socket and calls `on` with each `/ws` event. The handle is
 * live from the first event; `connection:ready` is the one to start from.
 */
export function openSocket(
  session: Session,
  on: (name: string, payload: unknown, live: Live) => void,
): Live {
  const socket = new WebSocket(URL, null, {
    headers: { Cookie: `access_token=${session.access}` },
    tags: { name: 'WS /socket.io' },
  });
  const live: Live = {
    socket,
    emit: (name, payload) =>
      socket.send(`42${NAMESPACE},${JSON.stringify([name, payload])}`),
  };
  socket.onmessage = (event?: MessageEvent) => {
    // Socket.IO's text frames: every one this gateway sends is a string.
    const frame = typeof event?.data === 'string' ? event.data : '';
    if (frame.startsWith('0')) socket.send(`40${NAMESPACE},`);
    else if (frame === '2') socket.send('3');
    else if (frame.startsWith(`42${NAMESPACE},`)) {
      const [name, payload] = JSON.parse(frame.slice(NAMESPACE.length + 3)) as [
        string,
        unknown,
      ];
      on(name, payload, live);
    }
  };
  return live;
}
