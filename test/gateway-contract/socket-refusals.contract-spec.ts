/**
 * @file A refused socket call, as the client receives it: one envelope on both
 * gateways, the error envelope HTTP sends, with the status HTTP would give
 * (gap 77).
 *
 * An ack's refusal and an `exception` frame are both
 * `{ success: false, statusCode, path, timestamp, error, details? }`: the
 * status is HTTP's for the same cause (a peer's gRPC code mapped as the HTTP
 * filter maps it, the lifecycle gate's 403), and the text is client-safe, never
 * a peer's address.
 */

import { randomUUID } from 'node:crypto';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { sign } from 'jsonwebtoken';
import { io, type Socket } from 'socket.io-client';
import {
  CLIENT_EVENTS,
  OrgStatus,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
} from '@synapsedesk/contracts';
import { toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import { type Gateway, GATEWAY_ENV, startGateway } from './gateway';
import { type Peers, startPeers, TEST_KEYS } from './peers';
import { readRunState } from './run-state';
import { rowFor } from './pending';

describe('a refused socket call', () => {
  // Unique to this suite, so no other suite's cached status or budget is read.
  const ORGANIZATION = 'a0770000-0000-4000-8000-000000000077';

  let gateway: Gateway;
  let peers: Peers;
  const sockets: Socket[] = [];

  /** A connected agent socket for a user of its own (its own event budget). */
  const connect = async (sub = randomUUID(), organizationId = ORGANIZATION) => {
    const socket = io(`${gateway.wsUrl}${REALTIME_SOCKET.namespace}`, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      extraHeaders: {
        cookie: `${GATEWAY_ENV.JWT_ACCESS_NAME}=${sign(
          {
            sub,
            organizationId,
            isSuperAdmin: false,
            departmentIds: [],
            permissionCodes: ['ticket.read.all'],
            isEmailVerified: true,
          },
          TEST_KEYS.access(),
          { algorithm: 'RS256', expiresIn: '15m' },
        )}`,
      },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once(REALTIME_EVENTS.connectionReady, () => resolve());
      socket.once('connect_error', reject);
    });

    return { socket, sub };
  };

  const send = (socket: Socket, body: Record<string, unknown> = {}) =>
    socket.emitWithAck(CLIENT_EVENTS.messageSend, {
      ticketId: randomUUID(),
      content: 'The printer is still on fire.',
      clientMessageId: randomUUID(),
      ...body,
    }) as Promise<Record<string, unknown>>;

  /** The whole envelope: exactly these keys, the namespace as `path`. */
  const expectEnvelope = (
    frame: Record<string, unknown>,
    expected: { statusCode: number; error: string; details?: unknown },
  ) => {
    expect(Object.keys(frame).sort()).toEqual(
      [
        'error',
        'path',
        'statusCode',
        'success',
        'timestamp',
        ...(expected.details ? ['details'] : []),
      ].sort(),
    );
    expect(frame).toMatchObject({
      success: false,
      path: REALTIME_SOCKET.namespace,
      ...expected,
    });
    expect(new Date(frame.timestamp as string).toISOString()).toBe(
      frame.timestamp,
    );
  };

  const ticketBy = (authorId: string) => ({
    id: randomUUID(),
    ticketNumber: 77,
    organizationId: ORGANIZATION,
    authorId,
    source: 2,
    status: 1,
    priority: 2,
    title: 'Printer is on fire',
    description: 'It is genuinely on fire',
    unreadCount: 0,
    createdAt: { seconds: 1_756_684_800, nanos: 0 },
    updatedAt: { seconds: 1_756_684_800, nanos: 0 },
  });

  beforeAll(async () => {
    const { redisUrl, natsUrl } = readRunState();
    peers = await startPeers();
    gateway = await startGateway({
      ...peers.env,
      REDIS_URL: redisUrl,
      NATS_URL: natsUrl,
    });
  }, 90_000);

  afterAll(async () => {
    for (const socket of sockets) socket.close();
    await gateway.stop();
    await peers.stop();
  });

  beforeEach(() => {
    peers.reset();
    peers.auth.on('OrganizationService/GetOrganizationStatus').always({
      status: toProtoOrgStatus(OrgStatus.ACTIVE),
      deleted: false,
    });
  });

  rowFor('Tickets')(
    '**an invalid body is a 400 naming the field**, before any peer is called',
    async () => {
      const { socket } = await connect();

      expectEnvelope(await send(socket, { ticketId: 'not-a-uuid' }), {
        statusCode: 400,
        error: 'ticketId must be a UUID!',
      });
      expect(peers.ticket.calls()).toHaveLength(0);
    },
  );

  rowFor('Tickets')(
    'a ticket the caller cannot write to is a 400 that says no more than "no ticket"',
    async () => {
      peers.ticket
        .on('TicketService/GetTicket')
        .fail(GrpcStatus.NOT_FOUND, 'No ticket');
      const { socket } = await connect();

      expectEnvelope(await send(socket), {
        statusCode: 400,
        error: 'No ticket with that id!',
      });
    },
  );

  rowFor('Tickets')(
    "**a peer that can't be reached is HTTP's 503**, in fixed words with no address",
    async () => {
      const { socket, sub } = await connect();
      const ticket = ticketBy(sub);
      peers.ticket.on('TicketService/GetTicket').always(ticket);
      peers.ticket
        .on('MessageService/CreateMessage')
        .fail(GrpcStatus.UNAVAILABLE, 'connect ECONNREFUSED 10.0.0.9:50052');

      expectEnvelope(await send(socket, { ticketId: ticket.id }), {
        statusCode: 503,
        error:
          'A service this request depends on is unavailable. Try again shortly!',
      });
    },
  );

  rowFor('Tickets')(
    "**a past-due workspace's write is HTTP's 403**, with the status as `details`",
    async () => {
      peers.auth.on('OrganizationService/GetOrganizationStatus').always({
        status: toProtoOrgStatus(OrgStatus.SUSPENDED_PAST_DUE),
        deleted: false,
      });
      // An organization of its own: the gate caches each one's status for
      // thirty seconds, and the rows above read this suite's as ACTIVE.
      const { socket } = await connect(randomUUID(), randomUUID());

      expectEnvelope(await send(socket), {
        statusCode: 403,
        error:
          'This workspace is suspended for non-payment. It is read-only until billing is settled!',
        details: { organizationStatus: OrgStatus.SUSPENDED_PAST_DUE },
      });
    },
  );

  rowFor('Tickets')(
    'past its budget, a send is a 400 "Too many requests"',
    async () => {
      // 30 a minute (`WS_EVENT_LIMITS`); the budget is spent before the
      // ticket is looked up, so a refused lookup still counts.
      peers.ticket
        .on('TicketService/GetTicket')
        .fail(GrpcStatus.NOT_FOUND, 'No ticket');
      const { socket } = await connect();
      for (let sent = 0; sent < 30; sent += 1) await send(socket);

      expectEnvelope(await send(socket), {
        statusCode: 400,
        error: 'Too many requests!',
      });
    },
  );

  rowFor('Tickets')(
    '**a handler with no ack refuses with an `exception` frame** in the same envelope',
    async () => {
      const { socket } = await connect();
      const frame = new Promise<Record<string, unknown>>((resolve) =>
        socket.once('exception', resolve),
      );

      socket.emit(CLIENT_EVENTS.ticketJoin, 'not-a-uuid');

      expectEnvelope(await frame, {
        statusCode: 400,
        error: 'A valid ticketId is required!',
      });
    },
  );
});
