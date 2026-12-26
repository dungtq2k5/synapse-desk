import { backgroundWorkDone } from '@synapsedesk/nest-common';
import { MessageAnswerStatus, toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import { Logger } from '@nestjs/common';
import { Observable, of, Subject, throwError } from 'rxjs';
import { faker } from '@faker-js/faker';
import { status as GrpcStatus } from '@grpc/grpc-js';
import {
  CLIENT_EVENTS,
  DOCUMENT_PATTERNS,
  OrgStatus,
  REALTIME_EVENTS,
  ReassignmentReason,
  TICKET_PATTERNS,
  TicketDomainEvent,
  TicketEventOf,
  ticketMessageGroupKey,
  TicketSource,
  TicketStatus,
  type TicketViewersPayload,
  CONNECTION_REFUSED_CODES,
  ORGANIZATION_PATTERNS,
  UNWATCHED_ANSWER_MS,
} from '@synapsedesk/contracts';
import {
  ACCESS_COOKIE,
  RealtimeFixture,
  bootstrapRealtimeTest,
  buildJwtPayload,
  noEventWithin,
  noMatchingEventWithin,
  signAccessToken,
  signTwoFactorToken,
  waitForEvent,
  waitForMatchingEvent,
  authenticatedAgent,
  API,
} from '../utils';
import {
  grpcError,
  timestamp,
  transportFailure,
  wireCreatedMessage,
  wireMessage,
  wirePage,
} from '../fixtures/wire';

import {
  AiStreamChunkPayloadDto,
  AiStreamDonePayloadDto,
  AiStreamErrorPayloadDto,
} from '../../src/modules/realtime/dto/realtime-payload.dto';
import type { WsResponse } from '../../src/common/interfaces/ws-response.interface';
import type { ErrorResponse } from '../../src/common/interfaces/http-response.interface';
import { RealtimeGateway } from '../../src/modules/realtime/realtime.gateway';
import { AiStreamService } from '../../src/modules/realtime/ai-stream.service';
import { WRITING_SECONDS } from '../../src/modules/tickets/answer-claims.service';
import { PresenceService } from '../../src/modules/realtime/presence.service';
import { WS_EVENT_LIMITS } from '../../src/modules/realtime/realtime.config';
import { assertRealtimeAttached } from '../../src/modules/realtime/realtime-attached';

/**
 * The real-time relay, end to end: a NATS publish in, a WebSocket frame out.
 *
 * Both ends are real — a real socket on a real ephemeral port, a real NATS
 * connection, the real Redis adapter. Only ticket-service's gRPC surface is
 * stubbed, because the relay's job is to translate events rather than to decide
 * anything about tickets.
 */
describe('the real-time relay (e2e)', () => {
  let fx: RealtimeFixture;

  const organizationId = faker.string.uuid();
  const ticketId = faker.string.uuid();
  const authorId = faker.string.uuid();
  const agentId = faker.string.uuid();

  /** The presence frame's envelope. */
  type WirePresence = { data: { userId: string; state: string } };

  /** A ticket the stubbed peer will hand back for the join authorization. */
  const wireTicket = (overrides: Record<string, unknown> = {}) => {
    return {
      id: ticketId,
      ticketNumber: 1,
      organizationId,
      authorId,
      source: 1,
      status: 2,
      priority: 2,
      title: 'Printer is on fire',
      description: 'It really is',
      currentAssigneeId: agentId,
      currentDepartmentId: faker.string.uuid(),
      unreadCount: 0,
      attachments: [],
      createdAt: timestamp(),
      updatedAt: timestamp(),
      ...overrides,
    };
  };

  // Return type narrowed to the variant, not the union: a test that reads
  // `.messageId` needs the compiler to know which member it has.
  const messageEvent = (): TicketEventOf<
    typeof TICKET_PATTERNS.messageCreated
  > => {
    return {
      pattern: TICKET_PATTERNS.messageCreated,
      organizationId,
      ticketId,
      ticketNumber: 4211,
      occurredAt: new Date().toISOString(),
      messageId: faker.string.uuid(),
      senderId: authorId,
      requesterId: authorId,
      assigneeId: null,
      isAiGenerated: false,
      isInternalNote: false,
      groupKey: ticketMessageGroupKey(ticketId),
    };
  };

  beforeAll(async () => {
    fx = await bootstrapRealtimeTest();
  }, 30_000);

  beforeEach(async () => {
    jest.clearAllMocks();
    // The default for every test: the ticket resolves, and the caller is its
    // author or assignee. Tests about refusal override it.
    fx.stubs.ticket.getTicket.mockReturnValue(of(wireTicket()));
    // The socket counters (`ws_event:…`, `ws_handshake:…`): every row
    // speaks as the same few users, and `message:send` allows 30 a minute, so
    // a row late in the file would otherwise be dropped for what earlier rows
    // sent.
    const counters = await fx.redis.keys('ws_*');
    if (counters.length > 0) await fx.redis.del(...counters);
  });

  afterAll(() => fx.close());

  // ------------------------------------------------------------- connection

  describe('handshake', () => {
    it('**the realtime server is attached once the gateway boots**', () => {
      expect(() => assertRealtimeAttached(fx.app)).not.toThrow();
    });

    it('accepts a valid access-token cookie and joins the identity rooms', async () => {
      const socket = await fx.connectClient({ organizationId });
      expect(socket.connected).toBe(true);
    });

    it('REFUSES a socket with no cookie at all', async () => {
      const socket = fx.connectRaw('');

      await expect(
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('still open')),
            3_000,
          );
          socket.on('disconnect', () => {
            clearTimeout(timer);
            resolve();
          });
          socket.on('connect_error', () => {
            clearTimeout(timer);
            resolve();
          });
        }),
      ).resolves.toBeUndefined();
    });

    it('REFUSES a malformed token', async () => {
      const socket = fx.connectRaw(`${ACCESS_COOKIE}=not-a-real-jwt`);

      await expect(
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('still open')),
            3_000,
          );
          socket.on('disconnect', () => {
            clearTimeout(timer);
            resolve();
          });
          socket.on('connect_error', () => {
            clearTimeout(timer);
            resolve();
          });
        }),
      ).resolves.toBeUndefined();
    });

    it('REFUSES a 2FA challenge token — a password alone is not a session', async () => {
      // Signed by the separate 2FA keypair, so it should already fail signature
      // verification. The check stays anyway: the failure it guards against is a
      // half-authenticated caller holding a full real-time session, which is
      // severe and silent.
      const challenge = signTwoFactorToken({
        sub: faker.string.uuid(),
        is2faPending: true,
      });
      const socket = fx.connectRaw(`${ACCESS_COOKIE}=${challenge}`);

      await expect(
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('still open')),
            3_000,
          );
          socket.on('disconnect', () => {
            clearTimeout(timer);
            resolve();
          });
          socket.on('connect_error', () => {
            clearTimeout(timer);
            resolve();
          });
        }),
      ).resolves.toBeUndefined();
    });

    it('**REFUSES a polling client, with a VALID cookie** — transports are pinned', async () => {
      // The multi-replica constraint, asserted at the one place it is
      // observable. Socket.IO's default list is `['polling', 'websocket']` and
      // the polling handshake is a sequence of HTTP requests that must reach
      // the SAME process — `@socket.io/redis-adapter` shares broadcasts, not
      // handshake state. `SecureGateway` pins `transports: ['websocket']` so
      // such a client fails immediately and visibly here, rather than working
      // on one pod and reconnect-looping on the next.
      //
      // The cookie is deliberately VALID: this must fail on the transport and
      // nothing else, or it would pass for the same reason the three tests
      // above do.
      const socket = fx.connectWithTransports(
        `${ACCESS_COOKIE}=${signAccessToken(buildJwtPayload({ organizationId }))}`,
        ['polling'],
      );

      await expect(
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('a polling client CONNECTED')),
            5_000,
          );
          socket.on('connect', () => {
            clearTimeout(timer);
            reject(new Error('a polling client CONNECTED'));
          });
          socket.on('connect_error', () => {
            clearTimeout(timer);
            resolve();
          });
        }),
      ).resolves.toBeUndefined();
    });
  });

  // ------------------------------------- a workspace whose status refuses reads

  describe('a workspace that refuses reads (gap 76)', () => {
    /** The `connection:refused` frame, and that the server then closed it. */
    const refusalOf = (socket: ReturnType<typeof fx.connectRaw>) =>
      new Promise<unknown>((resolve, reject) => {
        let frame: unknown;
        const timer = setTimeout(() => reject(new Error('still open')), 5_000);
        socket.on(REALTIME_EVENTS.connectionRefused, (refused: unknown) => {
          frame = refused;
        });
        socket.on('disconnect', (reason) => {
          clearTimeout(timer);
          if (reason === 'io server disconnect') resolve(frame);
          else reject(new Error(`closed by ${reason}`));
        });
      });

    const statusIs = (status: OrgStatus, deleted = false) =>
      fx.stubs.organization.getOrganizationStatus.mockReturnValue(
        of({ status: toProtoOrgStatus(status), deleted }),
      );

    // The fixture's default, back after each row: an override would outlive it.
    afterEach(() => statusIs(OrgStatus.ACTIVE));

    const cookieFor = (organizationId: string) =>
      `${ACCESS_COOKIE}=${signAccessToken(buildJwtPayload({ organizationId }))}`;

    it('**refuses a frozen workspace at the handshake, saying why**', async () => {
      statusIs(OrgStatus.FROZEN);

      const frame = await refusalOf(
        fx.connectRaw(cookieFor(faker.string.uuid())),
      );

      expect(frame).toEqual({
        success: false,
        message: 'This workspace is frozen. Contact support to restore access.',
        data: {
          code: CONNECTION_REFUSED_CODES.organizationUnavailable,
          organizationStatus: OrgStatus.FROZEN,
        },
      });
    });

    it('refuses a closed workspace, with no status, as HTTP does', async () => {
      statusIs(OrgStatus.ACTIVE, true);

      const frame = await refusalOf(
        fx.connectRaw(cookieFor(faker.string.uuid())),
      );

      expect(frame).toEqual({
        success: false,
        message:
          'This workspace has been closed. Contact support if this is unexpected.',
        data: { code: CONNECTION_REFUSED_CODES.organizationUnavailable },
      });
    });

    it("**closes an open socket when its workspace is frozen**, and no other workspace's", async () => {
      const frozen = faker.string.uuid();
      const member = await fx.connectClient({ organizationId: frozen });
      const neighbor = await fx.connectClient({
        organizationId: faker.string.uuid(),
      });
      const refused = refusalOf(member);

      await fx.publishOn(ORGANIZATION_PATTERNS.statusChanged, {
        pattern: ORGANIZATION_PATTERNS.statusChanged,
        organizationId: frozen,
        status: OrgStatus.FROZEN,
        deleted: false,
        occurredAt: new Date().toISOString(),
      });

      await expect(refused).resolves.toMatchObject({
        data: {
          code: CONNECTION_REFUSED_CODES.organizationUnavailable,
          organizationStatus: OrgStatus.FROZEN,
        },
      });
      expect(neighbor.connected).toBe(true);
    });

    it('**a status that cannot be read is SERVICE_UNAVAILABLE**, retryable, not a reason to sign in again', async () => {
      // No cached answer and auth-service unreachable: HTTP answers 503 for
      // this, and the socket says the same.
      fx.stubs.organization.getOrganizationStatus.mockReturnValue(
        throwError(() =>
          grpcError(
            GrpcStatus.UNAVAILABLE,
            'connect ECONNREFUSED 10.0.0.9:50051',
          ),
        ),
      );

      const frame = await refusalOf(
        fx.connectRaw(cookieFor(faker.string.uuid())),
      );

      expect(frame).toEqual({
        success: false,
        message:
          'A service this request depends on is unavailable. Try again shortly!',
        data: { code: CONNECTION_REFUSED_CODES.serviceUnavailable },
      });
    });

    it('a past-due workspace still connects, and a change to past-due closes nothing', async () => {
      statusIs(OrgStatus.SUSPENDED_PAST_DUE);
      const organizationId = faker.string.uuid();
      const member = await fx.connectClient({ organizationId });

      await fx.publishOn(ORGANIZATION_PATTERNS.statusChanged, {
        pattern: ORGANIZATION_PATTERNS.statusChanged,
        organizationId,
        status: OrgStatus.SUSPENDED_PAST_DUE,
        deleted: false,
        occurredAt: new Date().toISOString(),
      });
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(member.connected).toBe(true);
    });

    it('a Super Admin still connects while the gate would refuse a tenant', async () => {
      statusIs(OrgStatus.FROZEN);

      const superAdmin = await fx.connectClient({
        isSuperAdmin: true,
        organizationId: null,
      });

      expect(superAdmin.connected).toBe(true);
    });
  });

  // ------------------------------------------------------------ ticket:join

  describe('ticket:viewers', () => {
    const VIEWERS = () => `ticket-viewers:${ticketId}`;

    /** An agent's socket in the ticket, and the lists it receives. */
    const agentIn = async (sub: string) => {
      const socket = await fx.connectClient({
        sub,
        organizationId,
        permissionCodes: ['ticket.read.all'],
      });
      const lists: string[][] = [];
      socket.on(
        REALTIME_EVENTS.ticketViewers,
        (frame: { data: TicketViewersPayload }) =>
          lists.push(frame.data.viewers.map((viewer) => viewer.id)),
      );
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);
      return lists;
    };

    // Other rows' agents share this ticket; each row starts from none.
    beforeEach(() => fx.redis.del(VIEWERS()));

    it('**an agent in two tabs is one viewer**', async () => {
      const agent = faker.string.uuid();

      const lists = await agentIn(agent);
      await agentIn(agent);
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(lists.at(-1)).toEqual([agent]);
    });

    it("**a dead replica's viewer lapses**: an entry past its score is dropped at the next read", async () => {
      // As a replica that stopped re-scoring leaves it.
      await fx.redis.zadd(VIEWERS(), Date.now() - 1, 'ghost|dead-socket');
      const agent = faker.string.uuid();

      const lists = await agentIn(agent);
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(lists.at(-1)).toEqual([agent]);
    });
  });

  describe('5. ticket:join re-authorization', () => {
    it('ADMITS the ticket author', async () => {
      const socket = await fx.connectClient({ sub: authorId, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);

      await expect(
        waitForEvent(socket, REALTIME_EVENTS.ticketJoined),
      ).resolves.toMatchObject({ success: true, data: { ticketId } });
    });

    it('ADMITS the current assignee', async () => {
      const socket = await fx.connectClient({ sub: agentId, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);

      await expect(
        waitForEvent(socket, REALTIME_EVENTS.ticketJoined),
      ).resolves.toBeDefined();
    });

    it('ADMITS a caller holding ticket.read.all', async () => {
      const socket = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
        permissionCodes: ['ticket.read.all'],
      });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);

      await expect(
        waitForEvent(socket, REALTIME_EVENTS.ticketJoined),
      ).resolves.toBeDefined();
    });

    it('REFUSES a caller who is neither author, assignee, nor read-all', async () => {
      // The re-authorization that is non-optional. A room name is a
      // guessable UUID-keyed string, so joining one cannot be the permission
      // check.
      const socket = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
      });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);

      const error = await waitForEvent<{ success: boolean; error: string }>(
        socket,
        'exception',
      );
      expect(error.success).toBe(false);
      // Phrased as NOT FOUND, not "forbidden": "you may not see this" confirms
      // the ticket exists, which turns room joining into an existence oracle.
      expect(error.error).toMatch(/no ticket/i);
    });

    it('REFUSES when the ticket resolves in ANOTHER tenant', async () => {
      // The peer's queries are tenant-scoped, so a foreign id comes back NOT_FOUND.
      // The relay must treat that as a refusal rather than an error to retry.
      fx.stubs.ticket.getTicket.mockReturnValue(
        throwError(() => grpcError(GrpcStatus.NOT_FOUND, 'no such ticket')),
      );

      const socket = await fx.connectClient({
        sub: authorId,
        organizationId,
        permissionCodes: ['ticket.read.all'],
      });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);

      await expect(waitForEvent(socket, 'exception')).resolves.toMatchObject({
        success: false,
      });
    });

    it('FAILS CLOSED when the peer is unreachable', async () => {
      // Denying a legitimate watcher costs a page refresh. Admitting an
      // illegitimate one leaks a customer's support thread — so an error on the
      // authorization path can only mean no.
      fx.stubs.ticket.getTicket.mockReturnValue(
        throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'peer is down')),
      );

      const socket = await fx.connectClient({ sub: authorId, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);

      await expect(waitForEvent(socket, 'exception')).resolves.toMatchObject({
        success: false,
      });
    });

    it('REJECTS a non-UUID ticket id before any peer call', async () => {
      // There is no ValidationPipe on a socket frame unless one is wired per
      // handler, so the id is checked rather than trusted into a query.
      const socket = await fx.connectClient({ sub: authorId, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, "'; DROP TABLE tickets; --");

      await expect(waitForEvent(socket, 'exception')).resolves.toMatchObject({
        success: false,
      });
      expect(fx.stubs.ticket.getTicket).not.toHaveBeenCalled();
    });

    it('the exception frame uses the same envelope as an HTTP error', async () => {
      const socket = await fx.connectClient({ sub: faker.string.uuid() });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);

      const frame = await waitForEvent<Record<string, unknown>>(
        socket,
        'exception',
      );
      expect(frame).toMatchObject({
        success: false,
        statusCode: expect.any(Number),
        path: expect.any(String),
        timestamp: expect.any(String),
        error: expect.any(String),
      });
    });
  });

  // ------------------------------------------------------------- relaying

  /**
   * The internal-note disclosure that was live before this work.
   *
   * `message:new` fanned every message to `ticket:{id}`, and `canRead` admits
   * the ticket's AUTHOR — so the requester was in that room and received every
   * internal note in real time. The REST read strips them in its `WHERE`
   * clause, so `GET /tickets/:id/messages` was safe and only the push leaked: a
   * customer with the page open saw the agent-only note appear, and the same
   * customer after a refresh did not.
   */
  describe('Internal notes never reach the requester', () => {
    const internalNote = () => ({ ...messageEvent(), isInternalNote: true });

    /** A socket joined as the ticket's author — a customer, no permissions. */
    const asRequester = async () => {
      const socket = await fx.connectClient({
        sub: authorId,
        organizationId,
        permissionCodes: [],
      });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);

      return socket;
    };

    /** A socket joined as an agent holding the tenant queue. */
    const asAgent = async () => {
      const socket = await fx.connectClient({
        sub: agentId,
        organizationId,
        permissionCodes: ['ticket.read.all'],
      });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);

      return socket;
    };

    it('1. **an internal note does NOT reach the requester**', async () => {
      // The bug, pinned. Join as the author, publish an internal note, assert
      // silence.
      const requester = await asRequester();

      const silence = noEventWithin(requester, REALTIME_EVENTS.messageNew);
      await fx.publish(internalNote());

      await expect(silence).resolves.toBe(true);
    });

    it('2. the same note DOES reach an agent', async () => {
      // The other half, and the reason it is a separate test: a filter that
      // drops everything also passes test 1.
      const agent = await asAgent();

      const event = internalNote();
      const received = waitForEvent<typeof event>(
        agent,
        REALTIME_EVENTS.messageNew,
      );

      await fx.publish(event);

      expect((await received).messageId).toBe(event.messageId);
    });

    it('3. a NON-internal message reaches both', async () => {
      const requester = await asRequester();
      const agent = await asAgent();

      const event = messageEvent();
      const received = Promise.all([
        waitForEvent<typeof event>(requester, REALTIME_EVENTS.messageNew),
        waitForEvent<typeof event>(agent, REALTIME_EVENTS.messageNew),
      ]);

      await fx.publish(event);
      const [toRequester, toAgent] = await received;

      expect(toRequester.messageId).toBe(event.messageId);
      expect(toAgent.messageId).toBe(event.messageId);
    });

    it('4. losing `ticket.read.all` lands on RE-JOIN, not immediately', async () => {
      // Documents the boundary honestly rather than implying live revocation.
      // Room membership is authorized at join, so a socket that joined as an
      // agent keeps receiving until it re-joins — which is the stated boundary, and
      // what is deferred.
      //
      // The second socket is the "after re-join" case: same user, a token
      // without the permission, so it never enters the internal room.
      const stillAnAgent = await asAgent();
      const rejoined = await fx.connectClient({
        sub: agentId,
        organizationId,
        permissionCodes: [],
      });
      rejoined.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(rejoined, REALTIME_EVENTS.ticketJoined);

      const event = internalNote();
      const delivered = waitForEvent<typeof event>(
        stillAnAgent,
        REALTIME_EVENTS.messageNew,
      );
      const silence = noEventWithin(rejoined, REALTIME_EVENTS.messageNew);

      await fx.publish(event);

      expect((await delivered).messageId).toBe(event.messageId);
      await expect(silence).resolves.toBe(true);
    });
  });

  /**
   * `message:send`.
   *
   * **A transport, not a second write path.** The handler calls the same gRPC
   * RPC the HTTP controller calls, so these tests are about what only the socket
   * layer owns: the write predicate, the ack, and the idempotency the transport
   * itself creates.
   */
  describe('Message:send', () => {
    const messageId = faker.string.uuid();

    const sendFrom = async (
      socket: Awaited<ReturnType<typeof fx.connectClient>>,
      body: Record<string, unknown> = {},
    ) =>
      socket.emitWithAck(CLIENT_EVENTS.messageSend, {
        ticketId,
        content: 'The printer is still on fire.',
        clientMessageId: faker.string.uuid(),
        ...body,
      });

    beforeEach(() => {
      fx.stubs.message.createMessage.mockReturnValue(
        of(
          wireCreatedMessage({
            id: messageId,
            ticketId,
            senderId: authorId,
            content: 'The printer is still on fire.',
          }),
        ),
      );
    });

    it('1. reaches the SAME RPC the HTTP controller calls', async () => {
      // The whole design of the transport. Asserting the RPC — rather than a row — is
      // what proves there is no second write path: every downstream behavior
      // (the two-write invokeAi path, `ticket.message_created`, the audit row,
      // the notification producer) follows from this call being the same one.
      const author = await fx.connectClient({ sub: authorId, organizationId });

      const ack = await sendFrom(author, { content: 'Same path' });

      expect(fx.stubs.message.createMessage).toHaveBeenCalledTimes(1);
      expect(fx.stubs.message.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({ ticketId, content: 'Same path' }),
        expect.anything(),
      );
      expect(ack).toMatchObject({ success: true, data: { messageId } });
    });

    // Past-due only: a frozen tenant never gets a socket to write on (see
    // "a workspace that refuses reads").
    it.each([
      [
        OrgStatus.SUSPENDED_PAST_DUE,
        'This workspace is suspended for non-payment. It is read-only until billing is settled!',
      ],
    ])(
      '**a %s tenant cannot write over the socket**, refused as HTTP refuses it',
      async (organizationStatus, refusal) => {
        // The organization gate is an HTTP interceptor; a socket write reaches
        // ticket-service, which has no gate of its own, unless the gateway
        // refuses it here.
        fx.stubs.organization.getOrganizationStatus.mockReturnValue(
          of({ status: toProtoOrgStatus(organizationStatus), deleted: false }),
        );
        // A tenant of its own: the gate caches each tenant's status.
        const author = await fx.connectClient({
          sub: authorId,
          organizationId: faker.string.uuid(),
        });

        const ack = await sendFrom(author);

        expect(fx.stubs.message.createMessage).not.toHaveBeenCalled();
        expect(ack).toMatchObject({
          success: false,
          statusCode: 403,
          error: refusal,
          details: { organizationStatus },
        });
        // The fixture's default back: the handshake reads it too.
        fx.stubs.organization.getOrganizationStatus.mockReturnValue(
          of({ status: toProtoOrgStatus(OrgStatus.ACTIVE), deleted: false }),
        );
      },
    );

    it('2. the sender receives EXACTLY ONE message:new', async () => {
      // The double-delivery trap: emitting from the handler "for
      // latency" as well as from the NATS consumer delivers twice to the room,
      // including to the sender's own socket.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      author.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(author, REALTIME_EVENTS.ticketJoined);

      let frames = 0;
      author.on(REALTIME_EVENTS.messageNew, () => {
        frames += 1;
      });

      await sendFrom(author);
      // The handler itself must emit NOTHING; the consumer is what delivers.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(frames).toBe(0);

      await fx.publish(messageEvent());
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(frames).toBe(1);
    });

    it('3. **a `ticket.read.all` holder who is neither author nor assignee is DENIED**', async () => {
      // The first row of the matrix, and the one a read-predicate reuse gets wrong. Read-all
      // is an oversight permission, not a license to reply as the support
      // organization — and the failure is silent: the message posts, attributed
      // to someone who never took the ticket.
      const overseer = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
        permissionCodes: ['ticket.read.all'],
      });

      const ack = await sendFrom(overseer);

      expect(ack).toMatchObject({ success: false });
      expect(fx.stubs.message.createMessage).not.toHaveBeenCalled();
    });

    it('4. a CLOSED ticket refuses the write but stays readable', async () => {
      // Posting into a closed thread would reopen it as a side effect of a
      // message, and reopening is a transition the state machine owns.
      fx.stubs.ticket.getTicket.mockReturnValue(of(wireTicket({ status: 6 })));
      const author = await fx.connectClient({ sub: authorId, organizationId });

      const ack = await sendFrom(author);

      expect(ack).toMatchObject({ success: false });
      expect(fx.stubs.message.createMessage).not.toHaveBeenCalled();

      // And reading is unaffected — the join still succeeds.
      author.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(author, REALTIME_EVENTS.ticketJoined);
    });

    it('5. `isInternalNote` is FORWARDED, not silently coerced', async () => {
      // Silent coercion hides a client bug; forwarding lets ticket-service
      // refuse it and report it. The gateway is not the authority on who may
      // write an internal note — it only carries the ask.
      const author = await fx.connectClient({ sub: authorId, organizationId });

      await sendFrom(author, { isInternalNote: true });

      expect(fx.stubs.message.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({ isInternalNote: true }),
        expect.anything(),
      );
    });

    it('**5b. the text is trimmed, and nothing but spaces is refused**, as over HTTP', async () => {
      const author = await fx.connectClient({ sub: authorId, organizationId });

      await sendFrom(author, { content: '  Still broken.\n' });
      const blank = await sendFrom(author, { content: '   ' });

      expect(blank).toMatchObject({ success: false });
      expect(fx.stubs.message.createMessage).toHaveBeenCalledTimes(1);
      expect(fx.stubs.message.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'Still broken.' }),
        expect.anything(),
      );
    });

    it('6. the same `clientMessageId` is carried through for dedup', async () => {
      // The reconnect path, which is the NORMAL path. The gateway's half is
      // passing the id; ticket-service's half — one row, the original id — has
      // its own test against a real database.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const clientMessageId = faker.string.uuid();

      const first = await sendFrom(author, { clientMessageId });
      const second = await sendFrom(author, { clientMessageId });

      expect(first).toMatchObject({ data: { messageId } });
      expect(second).toMatchObject({ data: { messageId } });
      for (const call of fx.stubs.message.createMessage.mock.calls) {
        expect(call[0]).toMatchObject({ clientMessageId });
      }
    });

    it('**past its limit, a send is refused** and never reaches ticket-service', async () => {
      // Against the real Redis storage: the limit is only as good as the
      // store's write, and a refused write fails open.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { limit } = WS_EVENT_LIMITS[CLIENT_EVENTS.messageSend];

      for (let sent = 0; sent < limit; sent++) {
        expect(await sendFrom(author)).toMatchObject({ success: true });
      }
      const over = await sendFrom(author);

      expect(over).toMatchObject({ success: false });
      expect(fx.stubs.message.createMessage).toHaveBeenCalledTimes(limit);
    });

    it('7. a MISSING `clientMessageId` is refused', async () => {
      // Required rather than optional so a client cannot opt out of the
      // guarantee by omitting it — the transport creates the requirement.
      const author = await fx.connectClient({ sub: authorId, organizationId });

      const ack = await author.emitWithAck(CLIENT_EVENTS.messageSend, {
        ticketId,
        content: 'No id',
      });

      expect(ack).toMatchObject({ success: false });
      expect(fx.stubs.message.createMessage).not.toHaveBeenCalled();
    });

    it('8. an unknown field is refused rather than forwarded', async () => {
      // A socket frame reaches no ValidationPipe, so `forbidNonWhitelisted` is
      // enforced by hand in the handler. Without it, a client could set fields
      // the DTO never declared.
      const author = await fx.connectClient({ sub: authorId, organizationId });

      const ack = await sendFrom(author, { senderId: 'someone-else' });

      expect(ack).toMatchObject({ success: false });
      expect(fx.stubs.message.createMessage).not.toHaveBeenCalled();
    });

    it('9. `canWrite` FAILS CLOSED when ticket-service is unreachable', async () => {
      fx.stubs.ticket.getTicket.mockReturnValue(
        throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'down')),
      );
      const author = await fx.connectClient({ sub: authorId, organizationId });

      const ack = await sendFrom(author);

      expect(ack).toMatchObject({ success: false });
      expect(fx.stubs.message.createMessage).not.toHaveBeenCalled();
    });

    it('10. **a transport failure reaches the ack as the fixed message, with no address**', async () => {
      // The ack catches the error itself, so the HTTP filter never sees it —
      // it has to apply the same rule. A REAL grpc-js failure, whose details
      // name the host and port it could not reach.
      const failure = await transportFailure();
      fx.stubs.message.createMessage.mockReturnValue(throwError(() => failure));
      const author = await fx.connectClient({ sub: authorId, organizationId });

      const ack = (await sendFrom(author)) as { error?: string };

      // And HTTP's status for it, 503, not a 400 for every peer error.
      expect(ack).toMatchObject({ success: false, statusCode: 503 });
      expect(ack.error).toBe(
        'A service this request depends on is unavailable. Try again shortly!',
      );
      expect(ack.error).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/u);
    });

    it.each([
      [GrpcStatus.NOT_FOUND, 404],
      [GrpcStatus.ALREADY_EXISTS, 409],
      [GrpcStatus.PERMISSION_DENIED, 403],
    ])(
      "**a peer's gRPC code %s reaches the ack as HTTP's %s**, through the same mapping",
      async (code, statusCode) => {
        fx.stubs.message.createMessage.mockReturnValue(
          throwError(() => grpcError(code, 'Refused by ticket-service')),
        );
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });

        const ack = await sendFrom(author);

        expect(ack).toMatchObject({ success: false, statusCode });
      },
    );
  });

  /**
   * The AI streaming relay.
   *
   * The gap this closes: `Chat` has always been a server-stream and has always
   * been tested as one, and nothing carried it to a browser. The tests below
   * are about the SPLIT — the socket gets tokens, the room gets a message — and
   * about the three ways a stream ends that are not "it finished".
   *
   * What is stubbed is rag-service, so what is proven is this process's half:
   * that a cancel becomes an UNSUBSCRIBE (and therefore a gRPC cancellation),
   * that a partial answer is never persisted, and that the cap is not an error.
   * Whether a canceled generation writes its CANCELLED ledger row is
   * rag-service's half and is tested there.
   */
  describe('AI streaming', () => {
    const aiMessageId = faker.string.uuid();

    /** The envelope every server->client frame in this gateway uses. */
    // The REAL payload contracts, not a local approximation. `WireFrame` used
    // to be `{ success: boolean; data: Record<string, unknown> }` — which
    // asserted a strict contract loosely: `frame.data.token` typechecked
    // whatever the server actually sent, so a renamed or dropped field passed
    // here and broke a client. These are the same classes the emit sites
    // `satisfies`, so the test and the wire cannot disagree.
    type ChunkFrame = WsResponse<AiStreamChunkPayloadDto>;
    type DoneFrame = WsResponse<AiStreamDonePayloadDto>;
    type ErrorFrame = ErrorResponse & { data: AiStreamErrorPayloadDto };

    /**
     * Polls for a condition rather than sleeping a fixed time.
     *
     * Used for the disconnect test, where what is being waited for is a
     * teardown with no event to observe: a fixed sleep is either flaky or slow,
     * and this is neither.
     */
    const waitUntil = async (
      condition: () => boolean,
      timeoutMs = 3_000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error('condition never held');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    const token = (text: string) => ({ token: text, completion: undefined });

    const completion = (overrides: Record<string, unknown> = {}) => ({
      token: undefined,
      completion: {
        status: 1, // ANSWER_STATUS_DOC_ANSWER
        citations: [],
        generationId: faker.string.uuid(),
        content: 'Carry-over is five days.',
        ...overrides,
      },
    });

    const realSetTimeout = globalThis.setTimeout;
    /** Disconnects the client, once the server has seen it. */
    const dropped = async (
      socket: Awaited<ReturnType<typeof fx.connectClient>>,
    ) => {
      const seen = jest.spyOn(
        fx.app.get(AiStreamService, { strict: false }),
        'detachAll',
      );
      socket.disconnect();
      await waitUntil(() => seen.mock.calls.length === 1);
      seen.mockRestore();
    };

    /** Ended after each test: one left open outlives the connection it was for. */
    const opened: Subject<unknown>[] = [];
    afterEach(async () => {
      for (const subject of opened.splice(0)) subject.complete();
      await backgroundWorkDone();
    });

    /** A live stream the test drives frame by frame. */
    const controllable = () => {
      const subject = new Subject<unknown>();
      opened.push(subject);
      let unsubscribed = false;

      fx.stubs.rag.chat.mockReturnValue(
        new Observable((observer) => {
          const inner = subject.subscribe(observer);
          return () => {
            unsubscribed = true;
            inner.unsubscribe();
          };
        }) as never,
      );

      return { subject, wasUnsubscribed: () => unsubscribed };
    };

    const askFrom = async (
      socket: Awaited<ReturnType<typeof fx.connectClient>>,
      clientMessageId: string = faker.string.uuid(),
    ) =>
      (await socket.emitWithAck(CLIENT_EVENTS.messageSend, {
        ticketId,
        content: 'How much carry-over do I get?',
        clientMessageId,
        invokeAi: true,
      })) as {
        success: boolean;
        data?: { streamId?: string; messageId?: string };
      };

    beforeEach(() => {
      fx.stubs.message.createMessage.mockReturnValue(
        of(
          wireCreatedMessage({
            ticketId,
            senderId: authorId,
            content: 'How much carry-over do I get?',
          }),
        ),
      );
      fx.stubs.message.stopAnswer.mockReturnValue(of({}));
      // The transcript read the relay performs before opening the stream.
      fx.stubs.message.getAiTranscript.mockReturnValue(of({ turns: [] }));
      // The attachment read, which ticket-service answers. Empty by
      // default because that is the common question.
      fx.stubs.message.getAiAttachments.mockReturnValue(
        of({ parts: [], skipped: [] }),
      );
      fx.stubs.message.appendAiMessage.mockReturnValue(
        of(
          wireMessage({
            id: aiMessageId,
            ticketId,
            senderId: undefined,
            content: 'Carry-over is five days.',
            isAiGenerated: true,
          }),
        ),
      );
    });

    /**
     * A reply sent again with its own id: the first ack was lost or late. The
     * stub answers both with one stored message, as ticket-service does.
     */
    describe('a question sent twice', () => {
      let clientMessageId: string;
      beforeEach(() => (clientMessageId = faker.string.uuid()));
      const claimKey = (ack: Awaited<ReturnType<typeof askFrom>>) =>
        `answer-claim:${ack.data!.messageId}`;
      const claimSeconds = (ack: Awaited<ReturnType<typeof askFrom>>) =>
        fx.redis.ttl(claimKey(ack));

      it('**while its answer streams: is asked once**, and both acks carry the stored message', async () => {
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        controllable();

        const first = await askFrom(author, clientMessageId);
        expect(await claimSeconds(first)).toBeLessThanOrEqual(WRITING_SECONDS);
        const second = await askFrom(author, clientMessageId);

        expect(fx.stubs.rag.chat).toHaveBeenCalledTimes(1);
        expect(first.data?.streamId).toEqual(expect.any(String));
        expect(second).toMatchObject({
          success: true,
          data: { messageId: first.data?.messageId },
        });
        expect(second.data?.streamId).toBeUndefined();
      });

      it('**while an answer outlasts its claim: is still asked once**', async () => {
        const every = jest.spyOn(globalThis, 'setInterval');
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        const { subject } = controllable();
        const first = await askFrom(author, clientMessageId);
        // The timer the stream runs, as each time it comes round.
        const [renew, ms] = every.mock.calls.find(
          ([, period]) => period === (WRITING_SECONDS * 1000) / 3,
        )! as [() => void, number];
        const timer = every.mock.results[
          every.mock.calls.findIndex(([, period]) => period === ms)
        ].value as NodeJS.Timeout;
        const cleared = jest.spyOn(globalThis, 'clearInterval');
        every.mockRestore();

        await fx.redis.expire(claimKey(first), 5);
        renew();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await claimSeconds(first)).toBeGreaterThan(5);
        expect(await claimSeconds(first)).toBeLessThanOrEqual(WRITING_SECONDS);

        // Ended: the claim is the stored answer's now, and nothing renews it.
        const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);
        subject.next(completion());
        subject.complete();
        await done;
        // By identity: two timers of one period are equal by their content.
        expect(cleared.mock.calls.some(([one]) => one === timer)).toBe(true);
        cleared.mockRestore();
        const kept = await claimSeconds(first);
        renew();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await claimSeconds(first)).toBeGreaterThan(kept - 5);
      });

      it('**after the claim ran out, as when a pod died mid-answer: is asked again**', async () => {
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        controllable();
        const first = await askFrom(author, clientMessageId);
        await fx.redis.pexpire(claimKey(first), 1);
        await new Promise((resolve) => setTimeout(resolve, 20));

        await askFrom(author, clientMessageId);

        expect(fx.stubs.rag.chat).toHaveBeenCalledTimes(2);
      });

      it('**after its answer is stored: is not asked again**', async () => {
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        const { subject } = controllable();
        const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);
        const first = await askFrom(author, clientMessageId);
        subject.next(completion());
        subject.complete();
        await done;
        // Kept far longer than it was held for while it was written.
        expect(await claimSeconds(first)).toBeGreaterThan(WRITING_SECONDS);

        await askFrom(author, clientMessageId);

        expect(fx.stubs.rag.chat).toHaveBeenCalledTimes(1);
      });

      it('**after the connection that asked dropped: is not asked again**, since that answer is still written', async () => {
        const first = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        controllable();
        await askFrom(first, clientMessageId);
        await dropped(first);

        const back = await fx.connectClient({ sub: authorId, organizationId });
        const again = await askFrom(back, clientMessageId);

        expect(again.success).toBe(true);
        expect(fx.stubs.rag.chat).toHaveBeenCalledTimes(1);
      });

      it('**first over REST, whose reply was lost: is not asked again** over the socket', async () => {
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        controllable();
        await authenticatedAgent(fx.app, { sub: authorId, organizationId })
          .post(`${API}/tickets/${ticketId}/messages`)
          .send({
            content: 'How much carry-over do I get?',
            invokeAi: true,
            clientMessageId,
          })
          .expect(201);

        const again = await askFrom(author, clientMessageId);

        expect(again.success).toBe(true);
        expect(fx.stubs.rag.chat).not.toHaveBeenCalled();
      });

      /** The same reply, sent again over REST. ticket-service has it already. */
      const retryOverRest = (
        id = clientMessageId,
        answer: Observable<object> = of({}),
      ) => {
        fx.stubs.message.createMessage.mockReturnValue(
          of({ ...wireCreatedMessage(asked), alreadyStored: true }),
        );
        fx.stubs.message.answerMessage.mockReturnValue(answer);
        return authenticatedAgent(fx.app, { sub: authorId, organizationId })
          .post(`${API}/tickets/${ticketId}/messages`)
          .send({
            content: 'How much carry-over do I get?',
            invokeAi: true,
            clientMessageId: id,
          });
      };
      const asked = { id: faker.string.uuid(), ticketId, senderId: authorId };
      beforeEach(() => fx.redis.del(`answer-claim:${asked.id}`));
      const askFirst = (socket: Parameters<typeof askFrom>[0]) => {
        fx.stubs.message.createMessage.mockReturnValue(
          of(wireCreatedMessage(asked)),
        );
        return askFrom(socket, clientMessageId);
      };

      describe('**after a REST reply the gateway gave up on, which ticket-service stored and answers**', () => {
        /** ticket-service stores it, and its answer doesn't come back in time. */
        const gaveUp = async () => {
          fx.stubs.message.createMessage.mockReturnValueOnce(
            throwError(() => grpcError(GrpcStatus.DEADLINE_EXCEEDED, 'late')),
          );
          await authenticatedAgent(fx.app, { sub: authorId, organizationId })
            .post(`${API}/tickets/${ticketId}/messages`)
            .send({
              content: 'How much carry-over do I get?',
              invokeAi: true,
              clientMessageId: again,
            })
            .expect(({ status }) => expect(status).toBeGreaterThanOrEqual(500));
        };
        let again: string;
        beforeEach(() => {
          again = faker.string.uuid();
          fx.stubs.message.answerMessage.mockClear();
        });

        it('over REST: is not asked again', async () => {
          await gaveUp();
          await retryOverRest(again).expect(201);
          await retryOverRest(again).expect(201);

          expect(fx.stubs.message.answerMessage).not.toHaveBeenCalled();
        });

        it('over the socket: is not asked again', async () => {
          await gaveUp();
          fx.stubs.message.createMessage.mockReturnValue(
            of({ ...wireCreatedMessage(asked), alreadyStored: true }),
          );
          const author = await fx.connectClient({
            sub: authorId,
            organizationId,
          });
          controllable();

          const ack = await askFrom(author, again);

          expect(ack).toMatchObject({
            success: true,
            data: { messageId: asked.id },
          });
          expect(fx.stubs.rag.chat).not.toHaveBeenCalled();
        });

        it('**over the socket, when ticket-service never got it: is streamed**', async () => {
          await gaveUp();
          fx.stubs.message.createMessage.mockReturnValue(
            of(wireCreatedMessage(asked)),
          );
          const author = await fx.connectClient({
            sub: authorId,
            organizationId,
          });
          controllable();

          const ack = await askFrom(author, again);

          expect(ack.data?.streamId).toEqual(expect.any(String));
          expect(fx.stubs.rag.chat).toHaveBeenCalledTimes(1);
        });

        it('and one ticket-service never got is answered as a first', async () => {
          await gaveUp();
          fx.stubs.message.createMessage.mockReturnValue(
            of(wireCreatedMessage(asked)),
          );
          await authenticatedAgent(fx.app, { sub: authorId, organizationId })
            .post(`${API}/tickets/${ticketId}/messages`)
            .send({
              content: 'How much carry-over do I get?',
              invokeAi: true,
              clientMessageId: again,
            })
            .expect(201);

          expect(
            fx.stubs.message.createMessage.mock.lastCall![0],
          ).toMatchObject({ invokeAi: true, clientMessageId: again });
        });

        it('**one whose second asking failed may be asked a third time**', async () => {
          fx.stubs.message.createMessage.mockReturnValue(
            of({ ...wireCreatedMessage(asked), alreadyStored: true }),
          );
          await retryOverRest(
            again,
            throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'down')),
          ).expect(({ status }) => expect(status).toBeGreaterThanOrEqual(500));
          await retryOverRest(again).expect(201);

          expect(fx.stubs.message.answerMessage).toHaveBeenCalledTimes(2);
        });
      });

      it('**first over a socket whose answer failed, then over REST: is answered**, once', async () => {
        const first = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        const { subject } = controllable();
        await askFirst(first);
        await dropped(first);
        subject.error(grpcError(GrpcStatus.UNAVAILABLE, 'down'));
        await backgroundWorkDone();

        await retryOverRest().expect(201);
        await retryOverRest().expect(201);

        expect(fx.stubs.message.answerMessage).toHaveBeenCalledTimes(1);
        expect(fx.stubs.message.answerMessage.mock.calls[0][0]).toEqual({
          ticketId,
          messageId: asked.id,
        });
      });

      it('**first over a socket still streaming, then over REST: is not asked again**', async () => {
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        controllable();
        await askFirst(author);

        await retryOverRest().expect(201);

        expect(fx.stubs.message.answerMessage).not.toHaveBeenCalled();
      });

      it('over REST, when asking again fails: is refused, and may be asked once more', async () => {
        const down = () => {
          const request = retryOverRest();
          fx.stubs.message.answerMessage.mockReturnValue(
            throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'down')),
          );
          return request;
        };
        // This fixture has no HTTP filter to name the status.
        expect((await down()).status).toBeGreaterThanOrEqual(500);

        await retryOverRest().expect(201);

        expect(fx.stubs.message.answerMessage).toHaveBeenCalledTimes(2);
      });

      it('after its answer failed: is asked again', async () => {
        const author = await fx.connectClient({
          sub: authorId,
          organizationId,
        });
        const { subject } = controllable();
        const failed = waitForEvent(author, REALTIME_EVENTS.aiStreamError);
        await askFrom(author, clientMessageId);
        subject.error(grpcError(GrpcStatus.UNAVAILABLE, 'down'));
        await failed;

        const again = await askFrom(author, clientMessageId);

        expect(fx.stubs.rag.chat).toHaveBeenCalledTimes(2);
        expect(again.data?.streamId).toEqual(expect.any(String));
      });
    });

    it('1. **tokens arrive as MULTIPLE frames before done**', async () => {
      // One frame containing everything is the failure that looks like success:
      // every assertion about content passes, and the product is exactly as
      // slow as it was before streaming existed.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();

      const frames: string[] = [];
      const asked = new Set<string>();
      author.on(REALTIME_EVENTS.aiStreamChunk, (frame: ChunkFrame) => {
        frames.push(frame.data.token);
        asked.add(frame.data.askedMessageId);
      });
      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);

      const ack = await askFrom(author);
      for (const part of ['Carry-over ', 'is ', 'five ', 'days.']) {
        subject.next(token(part));
      }
      subject.next(completion());
      subject.complete();
      await done;

      expect(frames.length).toBeGreaterThan(1);
      expect(frames).toEqual(['Carry-over ', 'is ', 'five ', 'days.']);
      expect([...asked]).toEqual([ack.data?.messageId]);
    });

    it('2. the concatenated chunks equal the PERSISTED content', async () => {
      // Catches a mid-stream truncation, which otherwise reads as a short
      // answer — plausible, unremarkable, and wrong.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();

      let streamed = '';
      author.on(REALTIME_EVENTS.aiStreamChunk, (frame: ChunkFrame) => {
        streamed += frame.data.token;
      });
      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);

      await askFrom(author);
      subject.next(token('Carry-over '));
      subject.next(token('is five days.'));
      subject.next(completion({ content: 'Carry-over is five days.' }));
      subject.complete();
      await done;

      const [[persisted]] = fx.stubs.message.appendAiMessage.mock.calls;
      expect(streamed).toBe('Carry-over is five days.');
      expect((persisted as { content: string }).content).toBe(streamed);
    });

    it('**citations are PERSISTED with the answer, and the frame serves the same shape**', async () => {
      // The frame used to be the only carrier: a reload, an agent opening the
      // thread, or a GraphQL read saw bare text. What this suite can prove is
      // the gateway's half — the append carries the completion's citations, and
      // the frame emits the mapped shape `GET …/messages` serves. That they come
      // BACK from the column is ticket-service's suite, where the column is real.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      const cited = [
        {
          chunkId: 'chunk-1',
          documentId: 'doc-1',
          documentTitle: 'Handbook',
          pageNumber: 4,
          vectorPointId: 'point-1',
        },
        {
          chunkId: 'chunk-2',
          documentId: 'doc-2',
          documentTitle: 'A pasted text file',
          vectorPointId: 'point-2',
        },
      ];

      const done = waitForEvent<DoneFrame>(
        author,
        REALTIME_EVENTS.aiStreamDone,
      );
      await askFrom(author);
      subject.next(completion({ citations: cited }));
      subject.complete();
      const frame = await done;

      const [[appended]] = fx.stubs.message.appendAiMessage.mock.calls;
      expect((appended as { citations?: unknown }).citations).toEqual({
        items: cited,
      });

      expect(frame.data.citations).toEqual([
        { ...cited[0] },
        { ...cited[1], pageNumber: null },
      ]);
    });

    it('an answer that cited NOTHING is persisted as an empty list, not as no list', async () => {
      // An absent wrapper leaves the column NULL — "not recorded". A real answer
      // with no citations is a different fact, and the append must say so.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();

      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);
      await askFrom(author);
      subject.next(completion({ citations: [] }));
      subject.complete();
      await done;

      const [[appended]] = fx.stubs.message.appendAiMessage.mock.calls;
      expect((appended as { citations?: unknown }).citations).toEqual({
        items: [],
      });
    });

    it('**the model is sent the transcript ticket-service built, never the caller’s own list**', async () => {
      // An agent asks. Its list carries a note, which the posted answer must
      // not be built from.
      const agent = await fx.connectClient({
        sub: agentId,
        organizationId,
        permissionCodes: ['ticket.read.all'],
      });
      const { subject } = controllable();
      fx.stubs.message.listMessages.mockReturnValue(
        of(
          wirePage([
            wireMessage({
              content: 'this customer is about to churn',
              senderId: agentId,
              isInternalNote: true,
            }),
          ]),
        ),
      );
      const turns = [
        { role: 'user', content: 'It really is' },
        { role: 'assistant', content: 'On which floor?' },
      ];
      fx.stubs.message.getAiTranscript.mockReturnValue(of({ turns }));

      const done = waitForEvent(agent, REALTIME_EVENTS.aiStreamDone);
      await askFrom(agent);
      subject.next(completion());
      subject.complete();
      await done;

      const [[request]] = fx.stubs.rag.chat.mock.calls;
      expect((request as { history: unknown }).history).toEqual(turns);
      const [[asked]] = fx.stubs.message.getAiTranscript.mock.calls;
      expect(asked).toEqual({ ticketId });
    });

    it('**a REFUSED completion marks the message that was asked**', async () => {
      // The gateway holds this id, so the gateway sets the flag. Without it the
      // refused question stays in the transcript and every later turn in this
      // conversation re-sends it to the model.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      fx.stubs.message.excludeFromAiContext.mockReturnValue(of(wireMessage()));

      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);
      const ack = await askFrom(author);
      subject.next(
        completion({
          // 5 = ANSWER_STATUS_REFUSED. Named rather than numbered would be
          // better; the surrounding helpers here use the numeric form.
          status: 5,
          content: 'I cannot help with that.',
        }),
      );
      subject.complete();
      await done;

      expect(fx.stubs.message.excludeFromAiContext).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: ack.data?.messageId }),
        expect.anything(),
      );
      // And the status is persisted, so a thread read later can still tell a
      // refusal from an answer.
      const [[appended]] = fx.stubs.message.appendAiMessage.mock.calls;
      expect(
        (appended as { answerStatus?: MessageAnswerStatus }).answerStatus,
      ).toBe(MessageAnswerStatus.MESSAGE_ANSWER_STATUS_REFUSED);
    });

    it('an ordinary answer marks NOTHING', async () => {
      // The 99% path, and the one an over-eager write-back would slow down.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();

      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);
      await askFrom(author);
      subject.next(completion());
      subject.complete();
      await done;

      expect(fx.stubs.message.excludeFromAiContext).not.toHaveBeenCalled();
    });

    it('**the screenshot reaches `chat()`** — the third call site', async () => {
      // Chat is the surface this is about: a customer attaches an error
      // screenshot and asks what it means. Reaching generation without the
      // bytes produces an answer about the sentence alone.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      fx.stubs.message.getAiAttachments.mockReturnValue(
        of({
          parts: [
            {
              mimeType: 'image/png',
              data: Buffer.from('PNG bytes'),
              fileName: 'error.png',
            },
          ],
          skipped: [],
        }),
      );

      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);
      await askFrom(author);
      subject.next(completion());
      subject.complete();
      await done;

      const [[request]] = fx.stubs.rag.chat.mock.calls;
      expect((request as { attachments: unknown[] }).attachments).toEqual([
        {
          mimeType: 'image/png',
          data: Buffer.from('PNG bytes'),
          fileName: 'error.png',
        },
      ]);
    });

    it('**a skipped file is named to the user**, and the answer still goes', async () => {
      // Silence here is the failure OCR already hit once: the answer arrives,
      // says nothing about the zip, and reads as though the file was read and
      // found irrelevant. Names only — never contents.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      fx.stubs.message.getAiAttachments.mockReturnValue(
        of({ parts: [], skipped: ['logs.zip'] }),
      );

      const skipped = waitForEvent<{ data: { fileNames: string[] } }>(
        author,
        REALTIME_EVENTS.aiStreamAttachmentsSkipped,
      );
      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);

      await askFrom(author);
      subject.next(completion());
      subject.complete();

      expect((await skipped).data.fileNames).toEqual(['logs.zip']);
      await done;
    });

    it('**…and `chat()` is told a file was CARRIED, not just what survived**', async () => {
      // The half the test above cannot see. It asserts the USER is told; this
      // asserts the MODEL SERVICE is, and they are different channels with
      // different consequences.
      //
      // `pipeline.py` short-circuits a greeting before any model call, and it
      // used to key that on the parts it received — so "hi" plus a file nothing
      // could read arrived as zero parts, matched the greeting patterns, and
      // returned a canned "Hi!" for a message that carried an attachment. The
      // count is what tells it the difference, and it has been in hand here
      // since `getAiAttachments` returned.
      //
      // Zero parts and one skip is exactly the state attachment text
      // extraction makes routine: a `.docx` whose extraction failed.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      fx.stubs.message.getAiAttachments.mockReturnValue(
        of({ parts: [], skipped: ['quote.docx'] }),
      );

      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);
      await askFrom(author);
      subject.next(completion());
      subject.complete();
      await done;

      const [[request]] = fx.stubs.rag.chat.mock.calls;
      const sent = request as {
        attachments: unknown[];
        attachmentCount: number;
      };

      expect(sent.attachments).toEqual([]);
      expect(sent.attachmentCount).toBe(1);
    });

    it('3. **chunks reach ONLY the requesting socket**', async () => {
      // The room gets the message; the socket gets the stream. An agent
      // watching the thread has no use for another user's answer assembling
      // itself, and the finished message reaches them by the path that already
      // exists.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const watcher = await fx.connectClient({ sub: agentId, organizationId });
      watcher.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(watcher, REALTIME_EVENTS.ticketJoined);

      const { subject } = controllable();
      const silence = noEventWithin(watcher, REALTIME_EVENTS.aiStreamChunk);
      const done = waitForEvent(author, REALTIME_EVENTS.aiStreamDone);

      await askFrom(author);
      subject.next(token('Carry-over is five days.'));
      subject.next(completion());
      subject.complete();

      await done;
      await expect(silence).resolves.toBe(true);
    });

    it('4. **cancel UNSUBSCRIBES the gRPC call** rather than muting the socket', async () => {
      // The distinction is the whole point of the backpressure cap. Unsubscribing is what Nest
      // turns into `call.cancel()`, which reaches rag-service as a real
      // CANCELLED status and triggers the shielded ledger write there. A
      // socket-side `return` that merely stopped emitting would leave the
      // generation running, finishing, and billing — with nobody watching.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject, wasUnsubscribed } = controllable();

      const ack = await askFrom(author);
      subject.next(token('Carry-'));

      const cancelAck = (await author.emitWithAck(
        CLIENT_EVENTS.aiStreamCancel,
        { streamId: ack.data?.streamId },
      )) as { data?: { canceled?: boolean } };

      expect(cancelAck.data?.canceled).toBe(true);
      expect(wasUnsubscribed()).toBe(true);
      // And nothing was written: a canceled answer is a partial answer.
      expect(fx.stubs.message.appendAiMessage).not.toHaveBeenCalled();
      // The person stopped it, so ticket-service must not take it for lost.
      await waitUntil(
        () => fx.stubs.message.stopAnswer.mock.calls.length === 1,
      );
      expect(fx.stubs.message.stopAnswer.mock.calls[0][0]).toEqual({
        ticketId,
        messageId: ack.data?.messageId,
      });
    });

    it('5. **a dropped connection lets the answer finish, and it is stored**', async () => {
      // A blip or a gateway redeploy, not a decision: whoever asked finds the
      // answer in the thread when they are back.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject, wasUnsubscribed } = controllable();

      const ack = await askFrom(author);
      subject.next(token('Carry-'));
      await dropped(author);
      expect(wasUnsubscribed()).toBe(false);
      subject.next(token('over is five days.'));
      subject.next(completion());
      subject.complete();

      await waitUntil(
        () => fx.stubs.message.appendAiMessage.mock.calls.length === 1,
      );
      expect(fx.stubs.message.appendAiMessage.mock.calls[0][0]).toMatchObject({
        ticketId,
        content: 'Carry-over is five days.',
      });
      await backgroundWorkDone();
      expect(
        await fx.redis.ttl(`answer-claim:${ack.data!.messageId}`),
      ).toBeGreaterThan(WRITING_SECONDS);
      // Nobody pressed Stop: had it been lost, a person would get the question.
      expect(fx.stubs.message.stopAnswer).not.toHaveBeenCalled();
    });

    it('5a. **a connection that drops while the stream is still opening**: the same', async () => {
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      let read!: () => void;
      fx.stubs.message.getAiTranscript.mockReturnValue(
        new Observable((observer) => {
          read = () => {
            observer.next({ turns: [] });
            observer.complete();
          };
        }) as never,
      );
      author.emit(CLIENT_EVENTS.messageSend, {
        ticketId,
        content: 'How much carry-over do I get?',
        clientMessageId: faker.string.uuid(),
        invokeAi: true,
      });
      await waitUntil(() => read !== undefined);
      await dropped(author);

      const detached = jest.spyOn(
        fx.app.get(AiStreamService, { strict: false }),
        'detachAll',
      );
      read();
      await waitUntil(() => detached.mock.calls.length === 1);
      detached.mockRestore();
      subject.next(completion());
      subject.complete();

      await waitUntil(
        () => fx.stubs.message.appendAiMessage.mock.calls.length === 1,
      );
      expect(fx.stubs.message.appendAiMessage.mock.calls[0][0]).toMatchObject({
        ticketId,
      });
    });

    it('5b. **an answer nobody is connected for is cut off in the end**, and may be asked again', async () => {
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject, wasUnsubscribed } = controllable();
      const ack = await askFrom(author);

      const capped = jest
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation((run: () => void, ms?: number, ...rest: []) =>
          realSetTimeout(run, ms === UNWATCHED_ANSWER_MS ? 50 : ms, ...rest),
        );
      await dropped(author);
      subject.next(token('Carry-'));
      await waitUntil(() => wasUnsubscribed());
      capped.mockRestore();
      await backgroundWorkDone();

      expect(fx.stubs.message.appendAiMessage).not.toHaveBeenCalled();
      expect(await fx.redis.exists(`answer-claim:${ack.data!.messageId}`)).toBe(
        0,
      );
    });

    it('5c. **a client too slow to read its answer still gets it, stored**', async () => {
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject, wasUnsubscribed } = controllable();
      const chunks: string[] = [];
      author.on(REALTIME_EVENTS.aiStreamChunk, (frame: ChunkFrame) => {
        chunks.push(frame.data.token);
      });
      const noError = noEventWithin(author, REALTIME_EVENTS.aiStreamError);
      const done = waitForEvent<DoneFrame>(
        author,
        REALTIME_EVENTS.aiStreamDone,
      );
      await askFrom(author);
      subject.next(token('Carry-'));

      const wedged = jest
        .spyOn(
          fx.app.get<{ isWedged: () => boolean }>(AiStreamService, {
            strict: false,
          }),
          'isWedged',
        )
        .mockReturnValueOnce(true);
      subject.next(token('over is '));
      // Caught up, but the text it holds has a hole: nothing more is added.
      subject.next(token('five days.'));
      expect(wasUnsubscribed()).toBe(false);
      subject.next(completion());
      subject.complete();

      expect((await done).data).toMatchObject({
        messageId: aiMessageId,
        content: 'Carry-over is five days.',
      });
      expect(chunks).toEqual(['Carry-']);
      await noError;
      wedged.mockRestore();
    });

    it('6. **at the cap: `done` with an escalation, NEVER `error`**', async () => {
      // A 402-shaped frame tells the user the product is broken at the exact
      // moment it did the most useful thing available to it — handed them to a
      // human.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      fx.stubs.ticket.escalateTicket.mockReturnValue(of(wireTicket()));

      const noError = noEventWithin(author, REALTIME_EVENTS.aiStreamError);
      const done = waitForEvent<DoneFrame>(
        author,
        REALTIME_EVENTS.aiStreamDone,
      );

      await askFrom(author);
      subject.next(
        completion({ status: 4, content: '', generationId: '' }), // AT_CAP
      );
      subject.complete();

      expect((await done).data).toMatchObject({
        escalated: true,
        status: 'AT_CAP',
        messageId: null,
      });
      expect(fx.stubs.ticket.escalateTicket).toHaveBeenCalledTimes(1);
      // Not persisted as a message either — there is no answer to store.
      expect(fx.stubs.message.appendAiMessage).not.toHaveBeenCalled();
      await expect(noError).resolves.toBe(true);
    });

    it('**a refused question is appended and NOT escalated**', async () => {
      // A refusal takes the greeting path, not the at-cap one:
      // the user gets a visible reply, the thread keeps its record, and
      // nothing hands the ticket to a human — the question was rejected on its
      // content, and the workspace's budget is untouched.
      //
      // The status is what makes this legible afterwards. Reusing
      // `ANSWER_STATUS_GREETING` — which is what the short-circuit reported
      // before the enum gained a value — would file a refusal in the thread
      // labeled as a hello.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();

      const noError = noEventWithin(author, REALTIME_EVENTS.aiStreamError);
      const done = waitForEvent<DoneFrame>(
        author,
        REALTIME_EVENTS.aiStreamDone,
      );

      await askFrom(author);
      subject.next(token("I can't help with that request."));
      subject.next(
        completion({
          status: 5, // ANSWER_STATUS_REFUSED
          content: "I can't help with that request.",
          generationId: '',
        }),
      );
      subject.complete();

      expect((await done).data).toMatchObject({
        escalated: false,
        status: 'REFUSED',
      });
      expect(fx.stubs.ticket.escalateTicket).not.toHaveBeenCalled();
      expect(fx.stubs.message.appendAiMessage).toHaveBeenCalledTimes(1);
      await expect(noError).resolves.toBe(true);
    });

    it('7. **an error mid-stream persists NOTHING** — never a partial row', async () => {
      // A truncated answer written as though it were complete is worse than no
      // answer: it enters the permanent thread, is indistinguishable from a
      // finished one, and the user reads a policy that stops mid-sentence.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();

      const failed = waitForEvent<ErrorFrame>(
        author,
        REALTIME_EVENTS.aiStreamError,
      );

      await askFrom(author);
      subject.next(token('Carry-over is '));
      subject.error(new Error('the model went away'));

      expect((await failed).success).toBe(false);
      expect(fx.stubs.message.appendAiMessage).not.toHaveBeenCalled();
    });

    it('**7b. a transport failure mid-stream reaches `ai:stream:error` as the fixed message**', async () => {
      // `AiStreamService.fail` sends its own frame, outside every filter. A
      // rag-service that dropped mid-answer must not tell the client where it
      // lives.
      const failure = await transportFailure();
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();

      const failed = waitForEvent<ErrorFrame>(
        author,
        REALTIME_EVENTS.aiStreamError,
      );

      await askFrom(author);
      subject.next(token('Carry-over is '));
      subject.error(failure);

      const frame = await failed;
      // HTTP's status for it, through the mapping every socket refusal uses.
      expect(frame.statusCode).toBe(503);
      expect(frame.error).toBe(
        'A service this request depends on is unavailable. Try again shortly!',
      );
      expect(frame.error).not.toMatch(/ECONNREFUSED|127\.0\.0\.1/u);
    });

    it('**7c. a stream that ends without its answer is a 502**, in its own words', async () => {
      // The stream's own condition, not an error with a cause.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const { subject } = controllable();
      const failed = waitForEvent<ErrorFrame>(
        author,
        REALTIME_EVENTS.aiStreamError,
      );

      await askFrom(author);
      subject.next(token('Carry-over is '));
      subject.complete();

      await expect(failed).resolves.toMatchObject({
        success: false,
        statusCode: 502,
        error: 'The answer stream ended unexpectedly',
      });
    });

    it('8. **a cancel for a stream this socket does not own is IGNORED**', async () => {
      // Otherwise one socket cancels another's generation by guessing a uuid.
      // Answered `false` rather than refused: the caller's intent — "that
      // stream should not be running" — is satisfied either way, and an error
      // would be indistinguishable from a race with the stream finishing.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const stranger = await fx.connectClient({
        sub: agentId,
        organizationId,
      });
      const { subject, wasUnsubscribed } = controllable();

      const ack = await askFrom(author);
      subject.next(token('Carry-'));

      const cancelAck = (await stranger.emitWithAck(
        CLIENT_EVENTS.aiStreamCancel,
        { streamId: ack.data?.streamId },
      )) as { data?: { canceled?: boolean } };

      expect(cancelAck.data?.canceled).toBe(false);
      expect(wasUnsubscribed()).toBe(false);
    });

    it('9. **`invokeAi` is NOT forwarded to ticket-service** — no double answer', async () => {
      // The trap in taking the AI over: leaving the flag set means
      // ticket-service ALSO runs its unary `Draft` path and appends its own
      // reply, so one question produces two answers — one streamed, one not.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      controllable();

      await askFrom(author);

      const [[request]] = fx.stubs.message.createMessage.mock.calls;
      // Told an answer is on its way all the same, so one that never comes is found.
      expect(request).toMatchObject({ invokeAi: false, answerStreams: true });
    });

    it('9b. a message that doesn’t ask expects no answer', async () => {
      const author = await fx.connectClient({ sub: authorId, organizationId });
      await author.emitWithAck(CLIENT_EVENTS.messageSend, {
        ticketId,
        content: 'Thanks',
        clientMessageId: faker.string.uuid(),
      });

      const [[request]] = fx.stubs.message.createMessage.mock.calls;
      expect(request).not.toHaveProperty('answerStreams');
    });
  });

  /**
   * Edits, redactions, and Domain C's announcements.
   *
   * Two of these are disclosure tests wearing different clothes. The internal-note fix established
   * that a message-shaped frame picks its room from `isInternalNote`; the edit path's job
   * is to prove the two later events INHERIT that rather than re-deriving it.
   * This is the same shape one domain over: a department boundary that the
   * obvious room choice would walk straight through.
   */
  describe('Edits and redactions', () => {
    const messageId = faker.string.uuid();

    const editEvent = (
      isInternalNote: boolean,
    ): TicketEventOf<typeof TICKET_PATTERNS.messageUpdated> => ({
      pattern: TICKET_PATTERNS.messageUpdated,
      organizationId,
      ticketId,
      occurredAt: new Date().toISOString(),
      messageId,
      content: 'Actually, it is only smoking.',
      isInternalNote,
      editedAt: new Date().toISOString(),
    });

    const redactEvent = (
      isInternalNote: boolean,
    ): TicketEventOf<typeof TICKET_PATTERNS.messageRedacted> => ({
      pattern: TICKET_PATTERNS.messageRedacted,
      organizationId,
      ticketId,
      occurredAt: new Date().toISOString(),
      messageId,
      isInternalNote,
      redactedAt: new Date().toISOString(),
    });

    const joined = async (sub: string, permissionCodes?: string[]) => {
      const socket = await fx.connectClient({
        sub,
        organizationId,
        ...(permissionCodes
          ? { permissionCodes: permissionCodes as never }
          : {}),
      });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);

      return socket;
    };

    it('1. an INTERNAL edit reaches an agent and NOT the requester', async () => {
      // The internal-note fix, inherited. The requester is in `ticket:{id}` — they are its
      // author — so an edit routed to that room alone would deliver the new
      // text of an agent-only note to the customer.
      const agent = await joined(agentId, ['ticket.read.all']);
      const requester = await joined(authorId);

      const seen = waitForEvent(agent, REALTIME_EVENTS.messageUpdated);
      const silence = noEventWithin(requester, REALTIME_EVENTS.messageUpdated);

      await fx.publish(editEvent(true));

      await seen;
      await expect(silence).resolves.toBe(true);
    });

    it('2. a PUBLIC edit reaches the requester', async () => {
      const requester = await joined(authorId);
      const seen = waitForEvent<{ data?: unknown; content?: string }>(
        requester,
        REALTIME_EVENTS.messageUpdated,
      );

      await fx.publish(editEvent(false));

      expect(await seen).toMatchObject({
        messageId,
        content: 'Actually, it is only smoking.',
      });
    });

    it('3. **`message:deleted` carries NO content**', async () => {
      // The most direct way to defeat a redaction is to put the removed words
      // in the notice announcing their removal. Asserted on the frame rather
      // than trusted to the contract, because a future "helpful" addition would
      // compile fine.
      const requester = await joined(authorId);
      const seen = waitForEvent<Record<string, unknown>>(
        requester,
        REALTIME_EVENTS.messageDeleted,
      );

      await fx.publish(redactEvent(false));

      const frame = await seen;
      expect(frame).toMatchObject({ messageId });
      expect(frame).not.toHaveProperty('content');
    });

    it('4. an INTERNAL redaction obeys the same split', async () => {
      const agent = await joined(agentId, ['ticket.read.all']);
      const requester = await joined(authorId);

      const seen = waitForEvent(agent, REALTIME_EVENTS.messageDeleted);
      const silence = noEventWithin(requester, REALTIME_EVENTS.messageDeleted);

      await fx.publish(redactEvent(true));

      await seen;
      await expect(silence).resolves.toBe(true);
    });
  });

  describe('Document:indexed and the dept: rooms', () => {
    const documentId = faker.string.uuid();
    const departmentId = faker.string.uuid();
    const uploaderId = faker.string.uuid();

    const indexed = (overrides: Record<string, unknown> = {}) => ({
      pattern: DOCUMENT_PATTERNS.indexed,
      organizationId,
      documentId,
      occurredAt: new Date().toISOString(),
      chunkCount: 12,
      uploaderId,
      title: 'Q3 Redundancy Plan',
      isOrganizationWide: false,
      departmentIds: [departmentId],
      ...overrides,
    });

    it('1. **a department-scoped document does NOT reach a user outside it**', async () => {
      // The disclosure, pinned. `org:{id}` is the obvious room and it leaks the
      // document's EXISTENCE and TITLE to precisely the people the department
      // boundary excludes — and the title is usually the sensitive part.
      const insider = await fx.connectClient({
        organizationId,
        departmentIds: [departmentId],
      });
      const outsider = await fx.connectClient({
        organizationId,
        departmentIds: [faker.string.uuid()],
      });

      const seen = waitForEvent(insider, REALTIME_EVENTS.documentIndexed);
      const silence = noEventWithin(outsider, REALTIME_EVENTS.documentIndexed);

      await fx.publishOn(DOCUMENT_PATTERNS.indexed, indexed());

      await seen;
      await expect(silence).resolves.toBe(true);
    });

    it('2. an ORG-WIDE one reaches the whole tenant', async () => {
      const anyone = await fx.connectClient({
        organizationId,
        departmentIds: [],
      });
      const seen = waitForEvent<{ documentId: string }>(
        anyone,
        REALTIME_EVENTS.documentIndexed,
      );

      await fx.publishOn(
        DOCUMENT_PATTERNS.indexed,
        indexed({ isOrganizationWide: true, departmentIds: [] }),
      );

      expect((await seen).documentId).toBe(documentId);
    });

    it('3. a FAILURE reaches the uploader and nobody else', async () => {
      // Not department news: a document that would not parse is one person's
      // upload not working.
      const uploader = await fx.connectClient({
        sub: uploaderId,
        organizationId,
        departmentIds: [departmentId],
      });
      const colleague = await fx.connectClient({
        organizationId,
        departmentIds: [departmentId],
      });

      const seen = waitForEvent<{ reason: string }>(
        uploader,
        REALTIME_EVENTS.documentFailed,
      );
      const silence = noEventWithin(colleague, REALTIME_EVENTS.documentFailed);

      await fx.publishOn(DOCUMENT_PATTERNS.ingestionFailed, {
        pattern: DOCUMENT_PATTERNS.ingestionFailed,
        organizationId,
        documentId,
        occurredAt: new Date().toISOString(),
        reason: 'No extractable text — the pages are probably images',
        uploaderId,
        title: 'Scanned Handbook',
      });

      expect((await seen).reason).toContain('No extractable text');
      await expect(silence).resolves.toBe(true);
    });

    it('4. **sockets join `dept:` rooms from the JWT claim at connection**', async () => {
      // Asserted on membership rather than only on delivery, because delivery
      // could pass for the wrong reason — an implementation that fanned to
      // `org:` would satisfy a "did it arrive?" test and fail test 1.
      const socket = await fx.connectClient({
        organizationId,
        departmentIds: [departmentId],
      });

      // `find`, not a destructured `filter`: it stops at the first match, and
      // it states that one socket is expected rather than leaving a reader to
      // infer that from `[live]`.
      const live = (
        await fx.app.get(RealtimeGateway).server.fetchSockets()
      ).find((candidate) => candidate.id === socket.id);

      // Asserted, not assumed — and this is what `find` bought beyond style.
      // `const [live] = …filter(…)` is typed `T`, not `T | undefined`, so a
      // socket that had not joined failed on the NEXT line with a TypeError
      // about reading `rooms` of undefined: a passing-looking test crashing for
      // a reason that named nothing. `find` types the absence, so the compiler
      // demanded this line.
      expect(live).toBeDefined();
      expect([...live!.rooms]).toContain(`dept:${departmentId}`);
    });

    it('5. the uploader is told ONCE, not once per room they are in', async () => {
      // Socket.IO does not deduplicate across separate `.to()` calls, so an
      // uploader who is also in the document's department would get two frames
      // and a client rendering one toast per frame would render two.
      const uploader = await fx.connectClient({
        sub: uploaderId,
        organizationId,
        departmentIds: [departmentId],
      });

      let frames = 0;
      uploader.on(REALTIME_EVENTS.documentIndexed, () => {
        frames += 1;
      });

      await fx.publishOn(DOCUMENT_PATTERNS.indexed, indexed());
      await new Promise((resolve) => setTimeout(resolve, 400));

      expect(frames).toBe(1);
    });
  });

  /**
   * Presence.
   *
   * The most machinery for the least product, and the only feature here needing
   * a second instance to test honestly. Every test below fails against an
   * in-memory implementation that would look correct in review: the multi-tab
   * case, the crashed-pod case and the two-instance case are exactly the three
   * things process memory cannot express.
   */
  describe('Presence', () => {
    const presenceUser = faker.string.uuid();

    const presenceOf = (organization: string, user: string) =>
      fx.app.get(PresenceService).read(organization, user);

    /**
     * Waits for the connect-time presence write to land.
     *
     * It is deliberately fire-and-forget on the server — presence must not
     * delay `connection:ready`, the frame a client waits on before it may emit
     * anything — so a test that read immediately after connecting would race it.
     * Polled rather than slept: a fixed delay is either flaky or slow.
     */
    const presenceSettles = async (
      organization: string,
      user: string,
      expected: string,
    ): Promise<void> => {
      const deadline = Date.now() + 3_000;
      while ((await presenceOf(organization, user)) !== expected) {
        if (Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    const setPresence = async (
      socket: Awaited<ReturnType<typeof fx.connectClient>>,
      state: string,
    ) => socket.emitWithAck(CLIENT_EVENTS.presenceUpdate, { state });

    it('1. **closing ONE of two sockets keeps the user online**', async () => {
      // The multi-tab case, and the one in-memory socket tracking gets wrong:
      // presence is a property of the USER, not of a connection, so a key keyed
      // per user has nothing to decrement.
      const first = await fx.connectClient({
        sub: presenceUser,
        organizationId,
      });
      await fx.connectClient({ sub: presenceUser, organizationId });
      await presenceSettles(organizationId, presenceUser, 'online');

      first.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(await presenceOf(organizationId, presenceUser)).toBe('online');
    });

    it('2. **an explicit `busy` SURVIVES a new socket connecting**', async () => {
      // Explicit beats inferred. Connection is a floor, not a signal — an
      // unconditional write on connect would silently reset a user to `online`
      // and they would never know their colleagues were told they were free.
      const busyUser = faker.string.uuid();
      const first = await fx.connectClient({
        sub: busyUser,
        organizationId,
      });

      await setPresence(first, 'busy');
      expect(await presenceOf(organizationId, busyUser)).toBe('busy');

      await fx.connectClient({ sub: busyUser, organizationId });
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(await presenceOf(organizationId, busyUser)).toBe('busy');
    });

    it('2b. **a new socket announces only a change it made itself**', async () => {
      // A connect used to read the state, then record the connection, then
      // announce if the two differed; another socket's `busy` landing between
      // those awaits was announced a second time (the contract suite's
      // cross-replica row saw two frames on a slow runner). The read here is
      // the one taken before that update.
      const busyUser = faker.string.uuid();
      const watcher = await fx.connectClient({ organizationId });
      const first = await fx.connectClient({ sub: busyUser, organizationId });
      const busy = waitForMatchingEvent<WirePresence>(
        watcher,
        REALTIME_EVENTS.presence,
        (frame) =>
          frame.data.userId === busyUser && frame.data.state === 'busy',
      );
      await setPresence(first, 'busy');
      await busy;

      const frames: WirePresence[] = [];
      watcher.on(REALTIME_EVENTS.presence, (frame: WirePresence) => {
        if (frame.data.userId === busyUser) frames.push(frame);
      });
      const staleRead = jest
        .spyOn(fx.app.get(PresenceService), 'read')
        .mockResolvedValueOnce(null);
      await fx.connectClient({ sub: busyUser, organizationId });
      await new Promise((resolve) => setTimeout(resolve, 500));
      staleRead.mockRestore();

      expect(frames).toEqual([]);
      expect(await presenceOf(organizationId, busyUser)).toBe('busy');
    });

    it('3. **a user whose heartbeat stops expires with NO disconnect event**', async () => {
      // The crashed-pod case. A pod that dies never sends `disconnect`, so
      // anything derived from disconnect events leaks "online forever" — and
      // the leak is invisible, because the stale record looks exactly like a
      // live one.
      //
      // Simulated by expiring the key directly rather than by waiting sixty
      // seconds: what is being tested is that expiry alone takes a user
      // offline, with nothing else involved. The TTL's own arithmetic is
      // Redis's problem.
      const ghost = faker.string.uuid();
      await fx.connectClient({ sub: ghost, organizationId });
      await presenceSettles(organizationId, ghost, 'online');
      expect(await presenceOf(organizationId, ghost)).toBe('online');

      await fx.redis.del(`presence:${organizationId}:${ghost}`);

      // No disconnect was ever sent, and the user is gone anyway.
      expect(await presenceOf(organizationId, ghost)).toBeNull();
    });

    it('4. **a heartbeat with NO state change emits no frame**', async () => {
      // Otherwise every agent gets N frames per minute per peer carrying no
      // information — the cost scales with the square of the team, for nothing.
      const userId = faker.string.uuid();
      const user = await fx.connectClient({ sub: userId, organizationId });
      const watcher = await fx.connectClient({ organizationId });
      // Matched on the user: the watcher also hears its own `online`.
      const aboutUser = (frame: WirePresence) => frame.data.userId === userId;

      const busy = waitForMatchingEvent<WirePresence>(
        watcher,
        REALTIME_EVENTS.presence,
        (frame) => aboutUser(frame) && frame.data.state === 'busy',
      );
      await setPresence(user, 'busy');
      await busy;

      // The same state again — a heartbeat, in the shape clients actually send.
      const silence = noMatchingEventWithin<WirePresence>(
        watcher,
        REALTIME_EVENTS.presence,
        aboutUser,
      );
      await setPresence(user, 'busy');

      await expect(silence).resolves.toBe(true);
    });

    it('5. presence reaches the org room and NEVER another tenant', async () => {
      const otherOrg = faker.string.uuid();
      const userId = faker.string.uuid();
      const user = await fx.connectClient({
        sub: userId,
        organizationId,
      });
      const colleague = await fx.connectClient({ organizationId });
      const stranger = await fx.connectClient({ organizationId: otherOrg });

      // **Matched on the user, not "the first presence frame".** `colleague`
      // connecting broadcasts its OWN `online` to the org room through
      // `announceConnected`, and whether that lands before or after this
      // listener registers is a property of how busy the machine is — known
      // gap #13's second sighting, where this test saw `online` and expected
      // `away`. The frame this test is about is the one carrying `user`.
      const seen = waitForMatchingEvent<WirePresence>(
        colleague,
        REALTIME_EVENTS.presence,
        (frame) => frame.data.userId === userId,
      );
      // The stranger hears its own `online` in its own room; what must never
      // reach it is a frame about `user`.
      const silence = noMatchingEventWithin<WirePresence>(
        stranger,
        REALTIME_EVENTS.presence,
        (frame) => frame.data.userId === userId,
      );

      await setPresence(user, 'away');

      expect((await seen).data.state).toBe('away');
      await expect(silence).resolves.toBe(true);
    });

    it('6. **TWO INSTANCES agree on one user`s presence**', async () => {
      // The reason this is in Redis at all, and the test a single-instance suite
      // passes against in-memory state without noticing. The second gateway
      // shares nothing with the first except Redis — separate process-level
      // state, separate socket registry, its own port.
      const second = await bootstrapRealtimeTest();

      try {
        const shared = faker.string.uuid();
        const onFirst = await fx.connectClient({
          sub: shared,
          organizationId,
        });

        await setPresence(onFirst, 'busy');

        // Read through the OTHER instance's service, which never saw the socket
        // that set this.
        expect(
          await second.app.get(PresenceService).read(organizationId, shared),
        ).toBe('busy');
      } finally {
        await second.close();
      }
    }, 40_000);
  });

  /**
   * Typing indicators.
   *
   * Ephemeral: no table, no NATS subject, no audit. These four tests are about
   * what the design deliberately does NOT spend — an echo to the sender, a
   * frame per keystroke, and a server-side timer per socket per ticket.
   */
  describe('Typing', () => {
    const joined = async (sub: string) => {
      const socket = await fx.connectClient({ sub, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);

      return socket;
    };

    it('1. reaches OTHER sockets in the room and NOT the sender', async () => {
      const typist = await joined(authorId);
      const watcher = await joined(agentId);

      const seen = waitForEvent<{
        data: { userId: string; isTyping: boolean };
      }>(watcher, REALTIME_EVENTS.typing);
      const echo = noEventWithin(typist, REALTIME_EVENTS.typing);

      typist.emit(CLIENT_EVENTS.typingStart, ticketId);

      expect((await seen).data).toMatchObject({
        userId: authorId,
        isTyping: true,
      });
      await expect(echo).resolves.toBe(true);
    });

    it('2. ten frames in a burst relay ONCE — the storm guard', async () => {
      const typist = await joined(authorId);
      const watcher = await joined(agentId);

      let frames = 0;
      watcher.on(REALTIME_EVENTS.typing, () => {
        frames += 1;
      });

      for (let index = 0; index < 10; index++) {
        typist.emit(CLIENT_EVENTS.typingStart, ticketId);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(frames).toBe(1);
    });

    it('3. **a disconnect without `typing:stop` leaves NO server state**', async () => {
      // Asserted on the ABSENCE of state rather than on eventual silence: the
      // relay gate lives on `client.data`, which dies with the connection, so
      // there is nothing to prune and nothing a crashed pod could leak.
      const typist = await joined(authorId);
      typist.emit(CLIENT_EVENTS.typingStart, ticketId);
      await new Promise((resolve) => setTimeout(resolve, 150));

      const server = fx.app.get(RealtimeGateway).server;
      const socketId = typist.id;

      // The gate state exists while the socket does — otherwise this test
      // would pass against an implementation that never recorded anything.
      const live = (await server.fetchSockets()).find(
        (socket) => socket.id === socketId,
      );
      expect(live?.data).toHaveProperty(['typingAt', ticketId]);

      typist.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 250));

      // And it is gone with the socket, with nothing to prune: the gate lives
      // on `client.data`, so there is no map to leak an entry into and nothing
      // a crashed pod could leave behind.
      const remaining = await server.fetchSockets();
      expect(remaining.map((socket) => socket.id)).not.toContain(socketId);
    });

    it('4. does not reach a socket in a DIFFERENT ticket room', async () => {
      const typist = await joined(authorId);
      const elsewhere = await fx.connectClient({
        sub: agentId,
        organizationId,
      });

      const silence = noEventWithin(elsewhere, REALTIME_EVENTS.typing);
      typist.emit(CLIENT_EVENTS.typingStart, ticketId);

      await expect(silence).resolves.toBe(true);
    });

    it('5. a socket that never JOINED the room relays nothing', async () => {
      // Room membership IS the authorization — a client emitting typing for a
      // ticket it never joined broadcasts into a room it is not in, which
      // reaches nobody. Asserted rather than assumed, because the alternative
      // reading is that it reaches everyone.
      const watcher = await joined(agentId);
      const stranger = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
      });

      const silence = noEventWithin(watcher, REALTIME_EVENTS.typing);
      stranger.emit(CLIENT_EVENTS.typingStart, ticketId);

      await expect(silence).resolves.toBe(true);
    });
  });

  /**
   * A refusal is logged against the event that was actually refused.
   *
   * **Observability, tested, because the failure mode is silent.** `acknowledge`
   * is shared by three handlers, and it named `message:send` in its log line for
   * all of them — so a refused `presence:update` was reported as a refused
   * `message:send`. Nothing breaks, no test goes red, and the one person who
   * cares is reading the log at 3am to find out what a client was refused.
   *
   * Asserted on `Logger.prototype.warn` rather than on stdout: the gateway's
   * logger is a private instance, and the prototype is the one seam that catches
   * it without reaching into the class.
   */
  describe('refusals name the RIGHT event', () => {
    let warn: jest.SpyInstance;

    /** Every warning logged so far, as one searchable string. */
    const warnings = () =>
      warn.mock.calls.map(([line]) => String(line)).join('\n');

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    });

    afterEach(() => warn.mockRestore());

    it('a refused `presence:update` is logged as presence:update, NOT message:send', async () => {
      // The regression, pinned. An invalid state is the cheapest refusal to
      // provoke — `validateBody` throws, `acknowledge` catches, and the log line
      // is written on the way to the failure ack.
      const socket = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
      });

      const ack = await socket.emitWithAck(CLIENT_EVENTS.presenceUpdate, {
        state: 'dancing',
      });

      expect((ack as { success: boolean }).success).toBe(false);
      expect(warnings()).toContain(CLIENT_EVENTS.presenceUpdate);
      // The half that fails against the old code: it logged the wrong name, and
      // asserting only the presence of the right one would pass either way if a
      // future version logged both.
      expect(warnings()).not.toContain(CLIENT_EVENTS.messageSend);
    });

    it('a refused `ai:stream:cancel` is logged as ai:stream:cancel', async () => {
      // The second sharer of `acknowledge`, so this is the property rather than
      // a spot check: whichever handler refuses, its own name is the one logged.
      const socket = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
      });

      const ack = await socket.emitWithAck(CLIENT_EVENTS.aiStreamCancel, {
        streamId: 'not-a-uuid',
      });

      expect((ack as { success: boolean }).success).toBe(false);
      expect(warnings()).toContain(CLIENT_EVENTS.aiStreamCancel);
      expect(warnings()).not.toContain(CLIENT_EVENTS.messageSend);
    });

    it('a refused `message:send` still names message:send', async () => {
      // The one the old code got right by accident — kept so a fix that swapped
      // the constant for a different wrong one is caught too.
      const socket = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
      });

      const ack = await socket.emitWithAck(CLIENT_EVENTS.messageSend, {
        ticketId: 'not-a-uuid',
        content: 'hello',
        clientMessageId: faker.string.uuid(),
      });

      expect((ack as { success: boolean }).success).toBe(false);
      expect(warnings()).toContain(CLIENT_EVENTS.messageSend);
    });
  });

  describe('4. NATS in, WebSocket out', () => {
    it('BOTH clients in a ticket room receive message:new', async () => {
      const first = await fx.connectClient({ sub: authorId, organizationId });
      const second = await fx.connectClient({ sub: agentId, organizationId });

      first.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      second.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await Promise.all([
        waitForEvent(first, REALTIME_EVENTS.ticketJoined),
        waitForEvent(second, REALTIME_EVENTS.ticketJoined),
      ]);

      const event = messageEvent();
      const received = Promise.all([
        waitForEvent<typeof event>(first, REALTIME_EVENTS.messageNew),
        waitForEvent<typeof event>(second, REALTIME_EVENTS.messageNew),
      ]);

      await fx.publish(event);
      const [a, b] = await received;

      expect(a.messageId).toBe(event.messageId);
      expect(b.messageId).toBe(event.messageId);
      // The full domain event travels in the payload, so a client that wants
      // the distinction between event types reads `pattern` — the same
      // discriminant every other consumer switches on.
      expect(a.pattern).toBe(TICKET_PATTERNS.messageCreated);
    });

    it('5b. the groupKey survives the hop BYTE-EXACT', async () => {
      // The one field Domain B must get right FOR Domain E: `group_key`
      // collapses a burst into one notification, and grouping works on exact
      // string equality. Domain E cannot fix a wrong key later without a
      // backfill.
      const first = await fx.connectClient({ sub: authorId, organizationId });
      first.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(first, REALTIME_EVENTS.ticketJoined);

      const event = messageEvent();
      const received = waitForEvent<typeof event>(
        first,
        REALTIME_EVENTS.messageNew,
      );
      await fx.publish(event);

      expect((await received).groupKey).toBe(`ticket:${ticketId}:message`);
    });

    it('6. a client that never JOINED receives nothing', async () => {
      // The negative case, and the one that actually proves room scoping: that
      // joining works says nothing about whether not-joining excludes.
      const joined = await fx.connectClient({ sub: authorId, organizationId });
      const bystander = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
      });

      joined.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(joined, REALTIME_EVENTS.ticketJoined);

      const silence = noEventWithin(bystander, REALTIME_EVENTS.messageNew);
      const delivered = waitForEvent(joined, REALTIME_EVENTS.messageNew);

      await fx.publish(messageEvent());

      await expect(delivered).resolves.toBeDefined();
      await expect(silence).resolves.toBe(true);
    });

    it('6b. a client in ANOTHER tenant receives nothing tenant-wide', async () => {
      const insider = await fx.connectClient({
        organizationId,
        permissionCodes: ['ticket.read.all'],
      });
      const outsider = await fx.connectClient({
        organizationId: faker.string.uuid(),
        permissionCodes: ['ticket.read.all'],
      });

      const delivered = waitForEvent(insider, REALTIME_EVENTS.ticketCreated);
      const silence = noEventWithin(outsider, REALTIME_EVENTS.ticketCreated);

      await fx.publish({
        pattern: TICKET_PATTERNS.created,
        organizationId,
        ticketId: faker.string.uuid(),
        occurredAt: new Date().toISOString(),
        ticketNumber: 42,
        authorId,
        source: TicketSource.WEB,
        title: 'New ticket',
      });

      await expect(delivered).resolves.toBeDefined();
      await expect(silence).resolves.toBe(true);
    });

    it('6c. a new ticket reaches its author and the agents, never a colleague who is not an agent', async () => {
      // `org:{id}` is joined by every member; a colleague must not learn of a
      // ticket that REST would never show them.
      const author = await fx.connectClient({ sub: authorId, organizationId });
      const agent = await fx.connectClient({
        organizationId,
        permissionCodes: ['ticket.message.moderate'],
      });
      const colleague = await fx.connectClient({
        organizationId,
        permissionCodes: [],
      });

      const toAuthor = waitForEvent(author, REALTIME_EVENTS.ticketCreated);
      const toAgent = waitForEvent(agent, REALTIME_EVENTS.ticketCreated);
      const silence = noEventWithin(colleague, REALTIME_EVENTS.ticketCreated);

      await fx.publish({
        pattern: TICKET_PATTERNS.created,
        organizationId,
        ticketId: faker.string.uuid(),
        occurredAt: new Date().toISOString(),
        ticketNumber: 43,
        authorId,
        source: TicketSource.WEB,
        title: 'A colleague’s ticket',
      });

      await expect(toAuthor).resolves.toBeDefined();
      await expect(toAgent).resolves.toBeDefined();
      await expect(silence).resolves.toBe(true);
    });

    it('an assignment reaches the new assignee PERSONALLY, not just the room', async () => {
      // The assignee has almost certainly not joined the ticket room — being
      // assigned is how they learn it exists — so the room alone would reach
      // everyone except the one person who must act.
      const newAssignee = faker.string.uuid();
      const socket = await fx.connectClient({
        sub: newAssignee,
        organizationId,
      });

      const delivered = waitForEvent(socket, REALTIME_EVENTS.ticketAssigned);

      await fx.publish({
        pattern: TICKET_PATTERNS.assigned,
        assignmentId: faker.string.uuid(),
        organizationId,
        ticketId,
        ticketNumber: 4211,
        occurredAt: new Date().toISOString(),
        assignedToId: newAssignee,
        departmentId: faker.string.uuid(),
        assignedById: agentId,
      });

      await expect(delivered).resolves.toBeDefined();
    });

    it('a reassignment tells the PREVIOUS assignee too', async () => {
      const previous = faker.string.uuid();
      const socket = await fx.connectClient({ sub: previous, organizationId });

      // `ticket:updated`, not `ticket:assigned` — "this left your queue" is a
      // state change, and firing the assignment event would put it back on
      // their list.
      const delivered = waitForEvent(socket, REALTIME_EVENTS.ticketUpdated);
      const wrongEvent = noEventWithin(socket, REALTIME_EVENTS.ticketAssigned);

      await fx.publish({
        pattern: TICKET_PATTERNS.reassigned,
        assignmentId: faker.string.uuid(),
        organizationId,
        ticketId,
        ticketNumber: 4211,
        occurredAt: new Date().toISOString(),
        fromAssigneeId: previous,
        toAssigneeId: faker.string.uuid(),
        departmentId: faker.string.uuid(),
        assignedById: agentId,
        reason: ReassignmentReason.LOAD_BALANCING,
      });

      await expect(delivered).resolves.toBeDefined();
      await expect(wrongEvent).resolves.toBe(true);
    });

    it('a status change reaches the ticket room', async () => {
      const socket = await fx.connectClient({ sub: authorId, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);

      const delivered = waitForEvent<{ toStatus: string }>(
        socket,
        REALTIME_EVENTS.ticketUpdated,
      );

      await fx.publish({
        pattern: TICKET_PATTERNS.statusChanged,
        statusChangeId: faker.string.uuid(),
        organizationId,
        ticketId,
        ticketNumber: 4211,
        requesterId: faker.string.uuid(),
        occurredAt: new Date().toISOString(),
        fromStatus: TicketStatus.OPEN,
        toStatus: TicketStatus.RESOLVED,
        changedById: agentId,
      });

      expect((await delivered).toStatus).toBe(TicketStatus.RESOLVED);
    });

    it('an internal-note message never reaches the ORG room', async () => {
      // `message:new` goes only to the authorized ticket room. Broadcasting it
      // tenant-wide would be exactly the leak `is_internal_note` exists to
      // prevent.
      const bystander = await fx.connectClient({
        sub: faker.string.uuid(),
        organizationId,
      });

      const silence = noEventWithin(bystander, REALTIME_EVENTS.messageNew);
      await fx.publish({ ...messageEvent(), isInternalNote: true });

      await expect(silence).resolves.toBe(true);
    });

    it('leaving a room stops delivery', async () => {
      const socket = await fx.connectClient({ sub: authorId, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);

      socket.emit(CLIENT_EVENTS.ticketLeave, ticketId);
      // No confirmation frame for a leave, so give the server a moment to
      // process it before asserting on the absence.
      await new Promise((resolve) => setTimeout(resolve, 200));

      const silence = noEventWithin(socket, REALTIME_EVENTS.messageNew);
      await fx.publish(messageEvent());

      await expect(silence).resolves.toBe(true);
    });

    it('a malformed event does not kill the consumer', async () => {
      const socket = await fx.connectClient({ sub: authorId, organizationId });
      socket.emit(CLIENT_EVENTS.ticketJoin, ticketId);
      await waitForEvent(socket, REALTIME_EVENTS.ticketJoined);

      // Missing every field the handler reads.
      await fx.publish({
        pattern: TICKET_PATTERNS.messageCreated,
      } as unknown as TicketDomainEvent);

      // Still relaying afterwards, which is the assertion — a relay that threw
      // would have taken the subscription with it.
      const delivered = waitForEvent(socket, REALTIME_EVENTS.messageNew);
      await fx.publish(messageEvent());

      await expect(delivered).resolves.toBeDefined();
    });
  });

  // The Redis adapter's behavior across replicas — one frame per client for a
  // relayed event, cross-replica delivery for presence and typing — is
  // asserted in `realtime-replicas.e2e-spec.ts`, which boots two gateways.

  // ------------------------------------------------------ Domain E's relay

  describe('6. notifications reach the right socket, and only that one', () => {
    const notificationPayload = (recipientId: string) => ({
      organizationId,
      recipientId,
      notificationId: faker.string.uuid(),
      type: 'ticket.assigned',
      priority: 'NORMAL',
      title: 'Ticket #1042 assigned to you',
      body: 'You are now the assignee.',
      data: { ticketId, ticketNumber: 1042 },
      actionUrl: '/tickets/1042',
      groupKey: null,
      groupCount: 1,
      occurredAt: new Date().toISOString(),
    });

    it('emits `notification:new` to `user:{recipientId}` and NOWHERE else', async () => {
      // **The fan-out bug this test exists to prevent**: one `org:` emit here
      // would broadcast a single user's personal inbox to everybody connected
      // to the tenant. A notification is the one payload in this system where
      // the room choice is the whole privacy decision.
      const recipient = await fx.connectClient({
        sub: authorId,
        organizationId,
      });
      const bystander = await fx.connectClient({
        sub: agentId,
        organizationId,
      });

      const payload = notificationPayload(authorId);
      const received = waitForEvent<typeof payload>(
        recipient,
        REALTIME_EVENTS.notificationNew,
      );

      // Anything at all on the bystander's socket is a failure, so it is
      // watched for the SAME event rather than for a specific wrong one.
      let leaked = false;
      bystander.on(REALTIME_EVENTS.notificationNew, () => {
        leaked = true;
      });

      await fx.publishOn('notification.created', payload);
      const delivered = await received;

      expect(delivered.notificationId).toBe(payload.notificationId);
      // Enough to render and deep-link without a follow-up fetch.
      expect(delivered.title).toBe(payload.title);
      expect(delivered.actionUrl).toBe('/tickets/1042');
      expect(leaked).toBe(false);
    });

    it('emits `notification:updated` for a COALESCED notification', async () => {
      // A different client event from `new`, so the UI edits the toast it is
      // already showing rather than stacking a twelfth. Without the
      // distinction, grouping exists in the database and is invisible in the
      // UI — the same shape of failure as a subject with no subscriber.
      const recipient = await fx.connectClient({
        sub: authorId,
        organizationId,
      });

      const payload = {
        ...notificationPayload(authorId),
        groupKey: `ticket:${ticketId}:message`,
        groupCount: 12,
      };
      const received = waitForEvent<typeof payload>(
        recipient,
        REALTIME_EVENTS.notificationUpdated,
      );

      await fx.publishOn('notification.updated', payload);

      expect((await received).groupKey).toBe(`ticket:${ticketId}:message`);
    });

    it('emits BOTH `notification:read` and the authoritative unread count', async () => {
      // `read_at` is per-row rather than per-connection, so without this two
      // open tabs disagree until one refreshes — and dismissing on mobile
      // leaves the desktop badge lit. The count rides along so a client never
      // increments a local counter that is wrong the moment something is read
      // somewhere else.
      const recipient = await fx.connectClient({
        sub: authorId,
        organizationId,
      });

      const payload = {
        recipientId: authorId,
        notificationIds: [faker.string.uuid()],
        change: 'read' as const,
        unreadCount: 3,
        attachments: [],
      };

      const readEvent = waitForEvent<typeof payload>(
        recipient,
        REALTIME_EVENTS.notificationRead,
      );
      const countEvent = waitForEvent<{ count: number }>(
        recipient,
        REALTIME_EVENTS.notificationUnreadCount,
      );

      await fx.publishOn('notification.read', payload);

      expect((await readEvent).change).toBe('read');
      expect((await countEvent).count).toBe(3);
    });
  });
});
