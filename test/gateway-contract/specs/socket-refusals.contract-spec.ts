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
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_MESSAGE_CONTENT_LENGTH,
  OrgStatus,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
} from '@synapsedesk/contracts';
import { toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import { type Gateway, GATEWAY_ENV, startGateway } from '../utils/gateway';
import { type Peers, startPeers, TEST_KEYS } from '../utils/peers';
import { readRunState } from '../utils/run-state';
import { rowFor } from '../utils/pending';

describe('a refused socket call', () => {
  // Unique to this suite, so no other suite's cached status or budget is read.
  const ORGANIZATION = 'a0770000-0000-4000-8000-000000000077';

  let gateway: Gateway;
  let peers: Peers;
  const sockets: Socket[] = [];

  /** A connected agent socket for a user of its own (its own event budget). */
  const connect = async (
    sub = randomUUID(),
    organizationId = ORGANIZATION,
    origin?: string,
  ) => {
    const socket = io(`${gateway.wsUrl}${REALTIME_SOCKET.namespace}`, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      extraHeaders: {
        ...(origin && { origin }),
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
    '**a socket from an origin CORS does not list is refused at the handshake**; a listed one connects',
    async () => {
      await expect(
        connect(randomUUID(), ORGANIZATION, 'https://evil.example.com'),
      ).rejects.toThrow();

      const { socket } = await connect(
        randomUUID(),
        ORGANIZATION,
        'http://localhost:5173',
      );
      expect(socket.connected).toBe(true);
    },
  );

  rowFor('Tickets')(
    'a message exactly at the length limit passes validation and reaches the ticket service',
    async () => {
      const { socket } = await connect();

      await send(socket, { content: 'x'.repeat(MAX_MESSAGE_CONTENT_LENGTH) });

      expect(peers.ticket.calls().length).toBeGreaterThan(0);
    },
  );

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

  /**
   * A socket payload follows the HTTP body rules (no primitive is converted;
   * an explicit null is refused for being null), and the ack carries the
   * first constraint's message; Java's validation answers the same, word for
   * word (part 2b). Two of these are Node's wording quirks, kept rather than
   * fixed: a bare string where an object belongs, and a nested attachment
   * named only as `attachments`.
   */
  const VALIDATION: [string, string, (base: object) => unknown, string][] = [
    [
      'an unknown presence state',
      CLIENT_EVENTS.presenceUpdate,
      () => ({ state: 'dancing' }),
      'state must be one of the following values: online, away, busy, offline!',
    ],
    [
      'no presence state',
      CLIENT_EVENTS.presenceUpdate,
      () => ({}),
      'state must be one of the following values: online, away, busy, offline!',
    ],
    [
      'a presence field nobody declared',
      CLIENT_EVENTS.presenceUpdate,
      () => ({ state: 'online', mood: 'ok' }),
      'property mood should not exist!',
    ],
    [
      'a bare string for presence',
      CLIENT_EVENTS.presenceUpdate,
      () => 'online',
      'an unknown value was passed to the validate function!',
    ],
    [
      'an empty message',
      CLIENT_EVENTS.messageSend,
      (base) => ({ ...base, content: '' }),
      'content must be longer than or equal to 1 characters!',
    ],
    [
      'a message over the limit',
      CLIENT_EVENTS.messageSend,
      (base) => ({
        ...base,
        content: 'x'.repeat(MAX_MESSAGE_CONTENT_LENGTH + 1),
      }),
      `content must be shorter than or equal to ${MAX_MESSAGE_CONTENT_LENGTH} characters!`,
    ],
    [
      'no clientMessageId',
      CLIENT_EVENTS.messageSend,
      (base) => ({ ...base, clientMessageId: undefined }),
      'clientMessageId must be a UUID!',
    ],
    [
      'an explicit null invokeAi',
      CLIENT_EVENTS.messageSend,
      (base) => ({ ...base, invokeAi: null }),
      "invokeAi can't be null; leave it out instead!",
    ],
    [
      'a boolean given as a string',
      CLIENT_EVENTS.messageSend,
      (base) => ({ ...base, isInternalNote: 'yes' }),
      'isInternalNote must be a boolean value!',
    ],
    [
      'an internal note that asks the assistant',
      CLIENT_EVENTS.messageSend,
      (base) => ({ ...base, isInternalNote: true, invokeAi: true }),
      "An internal note can't ask the assistant!",
    ],
    [
      'too many attachments',
      CLIENT_EVENTS.messageSend,
      (base) => ({
        ...base,
        attachments: Array.from(
          { length: MAX_ATTACHMENTS_PER_MESSAGE + 1 },
          () => ({
            objectPath: 'a',
            fileName: 'b',
          }),
        ),
      }),
      `attachments must contain no more than ${MAX_ATTACHMENTS_PER_MESSAGE} elements!`,
    ],
    [
      'an attachment with no path',
      CLIENT_EVENTS.messageSend,
      (base) => ({ ...base, attachments: [{ objectPath: '', fileName: 'b' }] }),
      'attachments is invalid!',
    ],
    [
      'a message field nobody declared',
      CLIENT_EVENTS.messageSend,
      (base) => ({ ...base, mood: 'ok' }),
      'property mood should not exist!',
    ],
    [
      'a stream id that is not a UUID',
      CLIENT_EVENTS.aiStreamCancel,
      () => ({ streamId: 'x' }),
      'A valid streamId is required!',
    ],
    [
      'no stream id',
      CLIENT_EVENTS.aiStreamCancel,
      () => ({}),
      'A valid streamId is required!',
    ],
  ];

  rowFor('Tickets').each(VALIDATION)(
    '**%s** is refused as Node refuses it',
    async (_, event, body, error) => {
      const { socket } = await connect();
      const base = {
        ticketId: randomUUID(),
        content: 'The printer is still on fire.',
        clientMessageId: randomUUID(),
      };

      expectEnvelope(
        (await socket.emitWithAck(event, body(base))) as Record<
          string,
          unknown
        >,
        { statusCode: 400, error },
      );
      // Refused before any peer is asked.
      expect(peers.ticket.calls()).toHaveLength(0);
    },
  );
});
