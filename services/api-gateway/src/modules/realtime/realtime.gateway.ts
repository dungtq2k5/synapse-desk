import { HttpException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Namespace, Socket } from 'socket.io';
import { isUUID, validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  CLIENT_EVENTS,
  ClientEvent,
  CONNECTION_REFUSED_CODES,
  type ConnectionRefusedCode,
  deptRoom,
  isFullJwtPayload,
  JwtPayload,
  MaybeJwtPayload,
  NodeEnv,
  orgRoom,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
  RealtimeRoom,
  RequestContext,
  TicketViewersPayload,
  ticketInternalRoom,
  ticketRoom,
  userRoom,
  OrgAccess,
  OrgStatus,
  type TicketPattern,
  type DocumentPattern,
  type NotificationRealtimePattern,
  type AiStreamCancelAckPayload,
  type PresenceUpdateAckPayload,
  type MessageSendAckPayload,
} from '@synapsedesk/contracts';
import { formatErrorMsg, ShutdownCoordinator } from '@synapsedesk/nest-common';
import { SecureGateway } from '../../common/decorators/secure-gateway.decorator';
import { clientSafeMessage } from '../../common/filters/client-safe-message';
import { WsThrottlerService } from './ws-throttler.service';
import {
  WsAck,
  WsRefusal,
  WsResponse,
} from '../../common/interfaces/ws-response.interface';
import { socketStore } from './socket-store';
import { TicketAccessService } from './ticket-access.service';
import { MessagesService } from '../tickets/messages.service';
import { AiStreamService } from './ai-stream.service';
import { PresenceService } from './presence.service';
import { MetricsRegistry } from '../metrics/metrics.registry';
import { PresenceUpdateDto } from './dto/presence-update.dto';
import { MessageSendDto } from './dto/message-send.dto';
import {
  ConnectionReadyPayloadDto,
  ConnectionRefusedPayloadDto,
  PresencePayloadDto,
  TicketJoinedPayloadDto,
  TypingPayloadDto,
  MessageSendAckPayloadDto,
} from './dto/realtime-payload.dto';
import {
  PresenceState,
  TYPING_RELAY_INTERVAL_MS,
  TYPING_TTL_MS,
  WS_EVENT_LIMITS,
} from './realtime.config';
import { RevokedSessionsService } from '../../common/redis/revoked-sessions.service';
import { isAgent, orgAgentsRoom } from './agents';
import { TicketViewers } from './ticket-viewers.service';
import { TicketReferences } from '../tickets/ticket-references.service';
import { socketIp } from '../../common/utils/client-ip';
import {
  type OrganizationState,
  OrganizationStatusService,
} from '../../common/organization-status/organization-status.service';
import { organizationRefusal } from '../../common/organization-status/organization-refusal';
import { wsRefusal } from '../../common/filters/ws-refusal';
import { VALIDATION_PIPE_OPTIONS } from '../../common/config/validation.config';

/** Why a handshake was refused: the label of `websocket_handshakes_refused_total`. */
type HandshakeRefusal =
  | 'flood'
  | 'failed-handshakes'
  | 'per-user'
  | 'unauthenticated'
  | 'organization-unavailable'
  | 'service-unavailable';

/** What a handshake's cookie proves; see `RealtimeGateway.identify`. */
type HandshakeIdentity =
  | { kind: 'verified' | 'expired'; payload: JwtPayload }
  | { kind: 'unverified'; reason: string };

/** What a consumer relays to sockets, and the event metric is labeled with. */
export type RelayedPattern =
  TicketPattern | DocumentPattern | NotificationRealtimePattern;

/**
 * The gateway's real-time surface.
 *
 * It owns the Socket.IO server and NOTHING else — no database, no business
 * rules, no knowledge of what a ticket is beyond who may watch one. Events
 * arrive from `TicketEventsConsumer` over NATS; ticket-service publishes them
 * knowing nothing about WebSockets at all. That separation is what lets the
 * relay be replaced, or a second consumer added, without either side changing.
 *
 * Note what this class does NOT do: it exposes no method for a service to
 * "grab the server and emit". A shared mutable `server` field assigned from
 * `handleConnection` — a pattern that looks convenient — is undefined until the
 * first client connects, and makes every publisher silently depend on someone
 * having opened a socket first.
 */
@SecureGateway(REALTIME_SOCKET.namespace)
export class RealtimeGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  // A NAMESPACE, not the root `Server`: Nest injects `/ws`, whose `sockets` is
  // the map of THIS process's own sockets.
  @WebSocketServer() server!: Namespace;

  /**
   * Set as the servers stop accepting (the first `accepting` step of the
   * shutdown order, before the socket server closes). The adapter's Redis closes
   * after that, so a `ticket:viewers` broadcast from a departing socket would
   * fail inside the adapter, where no caller can catch it. The departing
   * sockets' entries lapse on their own (`TicketViewers.TTL_MS`).
   */
  private closing = false;

  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly ACCESS_COOKIE_NAME: string;
  private readonly isProduction: boolean;

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly wsThrottler: WsThrottlerService,
    private readonly ticketAccess: TicketAccessService,
    private readonly messages: MessagesService,
    private readonly aiStreams: AiStreamService,
    private readonly presence: PresenceService,
    private readonly metrics: MetricsRegistry,
    private readonly revokedSessions: RevokedSessionsService,
    private readonly viewers: TicketViewers,
    private readonly references: TicketReferences,
    private readonly organizationStatus: OrganizationStatusService,
    coordinator: ShutdownCoordinator,
  ) {
    // Registered before the adapter's socket-server step (this gateway is built
    // before `main.ts` makes the adapter), so it runs first.
    coordinator.register('accepting', 'realtime closing', () => {
      this.closing = true;
    });
    this.ACCESS_COOKIE_NAME =
      this.configService.getOrThrow<string>('JWT_ACCESS_NAME');
    this.isProduction =
      this.configService.getOrThrow<NodeEnv>('NODE_ENV') === 'production';
  }

  /**
   * Authenticates the handshake, then joins the two rooms the caller is
   * entitled to by identity alone.
   *
   * `user:{sub}` and `org:{organizationId}` need no authorization check because
   * both ids come from a VERIFIED token — a client cannot ask for someone
   * else's. `ticket:{id}` is the opposite and is handled below.
   */
  async handleConnection(client: Socket): Promise<void> {
    try {
      // The limits in layers (see `WsThrottlerService`): the flood ceiling
      // before any verification, then the failed or the per-user limit by
      // what the cookie proved.
      if (!(await this.wsThrottler.allowHandshake(client))) {
        this.shed(client, 'flood', 'Too many connections from this address');
        return;
      }

      const identity = this.identify(client);
      if (identity.kind === 'unverified') {
        if (!(await this.wsThrottler.allowFailed(client))) {
          this.shed(
            client,
            'failed-handshakes',
            'Too many connections from this address',
          );
          return;
        }
        throw new WsException(identity.reason);
      }
      // A verified signature, expired or revoked included, is charged to the
      // user it names, never to the address an office shares.
      if (!(await this.wsThrottler.allowUser(identity.payload.sub))) {
        this.shed(client, 'per-user', 'Too many connections for this account');
        return;
      }
      if (identity.kind === 'expired') {
        throw new WsException('Access token expired');
      }

      const payload = identity.payload;
      // A signed-out device's socket is refused at the door; one already
      // connected is dropped by `RevokedSocketSweep`.
      if (await this.revokedSessions.isRevoked(payload.sid)) {
        throw new WsException('Session revoked');
      }
      // The organization's status, read as HTTP reads it for a read: a frozen
      // or closed workspace is refused here, with the gate's own words.
      let refusal: HttpException | null;
      try {
        refusal = await this.readRefusal(payload);
      } catch (error) {
        // Not the caller's fault, and not a reason to sign in again: the
        // status couldn't be read at all (no cached answer, auth-service
        // unreachable). HTTP answers this 503; the socket says the same, and
        // the client retries after a wait.
        this.metrics.websocketHandshakesRefused.inc({
          reason: 'service-unavailable',
        });
        this.logger.warn(
          `Refused socket ${client.id}: organization ${payload.organizationId}'s status couldn't be read: ${formatErrorMsg(error)}`,
        );
        this.refuse(
          client,
          CONNECTION_REFUSED_CODES.serviceUnavailable,
          clientSafeMessage(error, {
            isProduction: this.isProduction,
            logger: this.logger,
            context: 'the socket handshake',
          }),
        );
        return;
      }
      if (refusal) {
        this.metrics.websocketHandshakesRefused.inc({
          reason: 'organization-unavailable',
        });
        this.logger.warn(
          `Refused socket ${client.id}: organization ${payload.organizationId} refuses reads`,
        );
        client.emit(
          REALTIME_EVENTS.connectionRefused,
          organizationRefusedFrame(refusal),
        );
        client.disconnect(true);
        return;
      }
      // `client.data` is typed `any` by socket.io — this is the one write to
      // it, and `requireUser()` below is the one read, so the unsafety is
      // contained to two lines rather than spread across every handler.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      client.data.user = payload;

      await client.join(userRoom(payload.sub));
      if (payload.organizationId) {
        await client.join(
          isAgent(payload)
            ? [
                orgRoom(payload.organizationId),
                orgAgentsRoom(payload.organizationId),
              ]
            : orgRoom(payload.organizationId),
        );
      }

      // **The department rooms, from the token**.
      //
      // Same reasoning as `user:` and `org:`: the ids come from a verified JWT,
      // so no authorization call is needed and a client cannot ask for a
      // department it is not in. They exist for `document:indexed`, which must
      // not be announced tenant-wide — a department-scoped document is
      // invisible to users outside its departments, and `org:` would disclose
      // its title to exactly the people that boundary excludes.
      //
      // Joined in ONE call rather than one per department: `join` takes an
      // array, and a user in twelve departments would otherwise pay twelve
      // sequential adapter round trips before `connection:ready` — the frame
      // every client waits on before it may emit anything.
      await client.join(payload.departmentIds.map(deptRoom));

      // AFTER the rooms are joined, never before: the whole point is that a
      // client receiving this may safely emit, and emitting depends on
      // `client.data.user` being set and the identity rooms being live.
      client.emit(REALTIME_EVENTS.connectionReady, {
        success: true,
        message: 'Connected',
        data: { userId: payload.sub, organizationId: payload.organizationId },
      } satisfies WsResponse<ConnectionReadyPayloadDto>);

      // AFTER `connection:ready`, and not awaited into it: presence is an
      // availability signal for colleagues, and a slow Redis must not delay the
      // frame that tells this client it may start talking.
      // eslint-disable-next-line @typescript-eslint/no-floating-promises -- nothing to say on a socket that is closing.
      void this.announceConnected(payload);

      // WebSocket traffic was entirely invisible to monitoring —
      // this process could hold ten thousand sockets and no dashboard would
      // show it. Counted AFTER authentication, so a flood of refused
      // handshakes does not read as legitimate load.
      this.metrics.websocketConnections.inc();

      this.logger.log(
        `Socket ${client.id} authenticated as ${payload.sub} (tenant ${payload.organizationId ?? 'platform'})`,
      );
    } catch (error) {
      this.logger.warn(`Refused socket ${client.id}: ${formatErrorMsg(error)}`);
      this.metrics.websocketHandshakesRefused.inc({
        reason: 'unauthenticated',
      });
      this.refuse(
        client,
        CONNECTION_REFUSED_CODES.unauthenticated,
        'Sign in again',
      );
    }
  }

  /** Refuses a handshake past one of the limits, counted under that limit. */
  private shed(
    client: Socket,
    reason: Exclude<HandshakeRefusal, 'unauthenticated'>,
    message: string,
  ): void {
    this.metrics.websocketHandshakesRefused.inc({ reason });
    this.refuse(client, CONNECTION_REFUSED_CODES.rateLimited, message);
  }

  /**
   * Tells the socket why, then drops it. A disconnect alone is
   * `io server disconnect` whatever the cause, which socket.io never retries,
   * so the code is what lets a client choose between refreshing its session
   * and waiting.
   *
   * HARD disconnect: an unauthenticated socket left open is a socket that will
   * try again on the next frame, and every attempt costs a verification.
   */
  refuse(client: Socket, code: ConnectionRefusedCode, message: string): void {
    client.emit(REALTIME_EVENTS.connectionRefused, {
      success: false,
      message,
      data: { code },
    } satisfies WsRefusal<ConnectionRefusedPayloadDto>);
    client.disconnect(true);
  }

  /**
   * Closes this replica's sockets in an organization whose new status refuses
   * reads (frozen, or closed), each told why first. Every replica runs it from
   * `organization.status_changed`, so the local room is the right reach: a
   * room-wide broadcast would reach each socket once per replica.
   *
   * A Super Admin's socket is in no `org:` room, so it stays.
   */
  closeOrganization(organizationId: string, state: OrganizationState): void {
    const refusal = organizationRefusal(state, OrgAccess.READ);
    if (!refusal) return;

    const room = this.server.local.in(orgRoom(organizationId));
    room.emit(
      REALTIME_EVENTS.connectionRefused,
      organizationRefusedFrame(refusal),
    );
    room.disconnectSockets(true);
    this.logger.log(
      `Closed organization ${organizationId}'s sockets on this replica: its status refuses reads`,
    );
  }

  /** The refusal a tenant's socket gets for reading, or null (a Super Admin passes). */
  private async readRefusal(
    payload: JwtPayload,
  ): Promise<HttpException | null> {
    if (payload.isSuperAdmin || !payload.organizationId) return null;

    return organizationRefusal(
      await this.organizationStatus.get(payload.organizationId),
      OrgAccess.READ,
    );
  }

  /**
   * Cancels whatever this socket still had running.
   *
   * **This is the cancellation that actually happens.** `ai:stream:cancel`
   * covers a user who pressed stop; closing the tab is the same intent
   * expressed the way people actually express it, and without this the gRPC
   * call runs to completion, is billed in full, and emits its tokens at a
   * socket that is gone.
   *
   * Nothing else needs cleaning: every other piece of per-socket state on this
   * gateway lives on `client.data` and dies with the connection. Streams are
   * the exception because they hold something OUTSIDE the process.
   */
  async handleDisconnect(client: Socket): Promise<void> {
    this.aiStreams.cancelAll(client);

    // Only for sockets that were counted. `handleConnection` increments after
    // authentication, so decrementing unconditionally would drift the gauge
    // negative under a handshake flood — and a gauge that goes negative is one
    // nobody trusts again.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const user = client.data.user as JwtPayload | undefined;
    if (!user) return;
    this.metrics.websocketConnections.dec();

    // The tickets it was viewing lose a viewer.
    if (this.closing) return;
    let left: string[];
    try {
      left = await this.viewers.disconnect(client.id);
    } catch (error) {
      this.logger.warn(`Ticket viewers not cleared: ${formatErrorMsg(error)}`);
      return;
    }
    for (const ticketId of left) {
      await this.updateViewers(ticketId, user, client, () =>
        Promise.resolve(true),
      );
    }
  }

  /**
   * `presence:update`.
   *
   * **The ONLY writer.** Connecting sets a floor and a heartbeat refreshes a
   * TTL; neither states anything about the user's intent. Keeping one writer is
   * what makes "last write wins" a complete rule rather than the first half of
   * a precedence table.
   *
   * **Emitted on TRANSITION only.** The same frame doubles as the heartbeat —
   * a client sends its current state once a minute to keep the key alive — so
   * broadcasting unconditionally would give every agent one frame per minute per
   * peer carrying no information. `set` returns whether anything changed, and
   * silence is the answer when nothing did.
   */
  @SubscribeMessage(CLIENT_EVENTS.presenceUpdate)
  async handlePresenceUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<PresenceUpdateAckPayload>> {
    return this.acknowledge(client, CLIENT_EVENTS.presenceUpdate, async () => {
      const payload = this.requireUser(client);
      await this.requireEventBudget(client, CLIENT_EVENTS.presenceUpdate);

      const dto = await this.validateBody(PresenceUpdateDto, body);

      // A platform-level account has no tenant, so there is no org room to
      // announce into and no colleagues to announce to. Accepted rather than
      // refused: the client's own state is still valid, it simply has no
      // audience.
      if (!payload.organizationId) {
        return {
          success: true,
          message: 'Presence updated',
          data: { state: dto.state },
        };
      }

      const { changed, state } = await this.presence.set(
        payload.organizationId,
        payload.sub,
        dto.state,
      );

      if (changed) {
        this.emitPresence(payload.organizationId, payload.sub, state);
      }

      return {
        success: true,
        message: 'Presence updated',
        data: { state },
      };
    });
  }

  /**
   * Joining a ticket room is an AUTHORIZATION decision, not a subscription.
   *
   * `ticket:{uuid}` is a guessable string that any connected client can ask
   * for, so `client.join()` without a check would make every ticket in the
   * system readable by anyone with a session — the room name is not a secret
   * and was never meant to be one.
   *
   * The check is the same one `GET /tickets/:id` performs, delegated to
   * `TicketAccessService` so there is one answer to "may this person see this
   * ticket?" rather than an HTTP one and a WebSocket one that drift.
   */
  @SubscribeMessage(CLIENT_EVENTS.ticketJoin)
  async handleTicketJoin(
    @ConnectedSocket() client: Socket,
    @MessageBody() ticketId: unknown,
  ): Promise<void> {
    const payload = this.requireUser(client);
    await this.requireEventBudget(client, CLIENT_EVENTS.ticketJoin);
    const id = this.requireTicketId(ticketId);

    const allowed = await this.ticketAccess.canRead(id, payload, client);
    if (!allowed) {
      // NOT_FOUND phrasing rather than "forbidden", for the same reason every
      // by-id route returns 404: "you may not see this" confirms the ticket
      // exists, which turns room joining into a cross-tenant existence oracle.
      throw new WsException('No ticket with that id');
    }

    await client.join(ticketRoom(id));

    // **The agent-only half**. Joined only by a socket whose caller is an
    // agent (`isAgent`) at THIS moment, which is what makes the internal-note
    // fan-out a single room emit rather than a per-socket permission read on
    // every message.
    //
    // Read from the verified token, not re-fetched: the permission set is a JWT
    // claim, and the whole design accepts that a revocation lands on the next
    // join.
    if (isAgent(payload)) {
      await client.join(ticketInternalRoom(id));
      await this.updateViewers(id, payload, client, async () => {
        await this.viewers.join(id, client.id, payload.sub);
        return true;
      });
    }

    client.emit(REALTIME_EVENTS.ticketJoined, {
      success: true,
      message: 'Joined ticket room',
      data: { ticketId: id },
    } satisfies WsResponse<TicketJoinedPayloadDto>);
  }

  @SubscribeMessage(CLIENT_EVENTS.ticketLeave)
  async handleTicketLeave(
    @ConnectedSocket() client: Socket,
    @MessageBody() ticketId: unknown,
  ): Promise<void> {
    // No authorization check: leaving a room you are not in is a no-op, and
    // refusing it would only make a client's cleanup path conditional.
    const payload = this.requireUser(client);
    await this.requireEventBudget(client, CLIENT_EVENTS.ticketLeave);
    const id = this.requireTicketId(ticketId);

    await client.leave(ticketRoom(id));
    // Both halves, unconditionally. Leaving a room you are not in is a no-op,
    // and making this conditional on the permission would leave an agent whose
    // permission was revoked mid-session still in the internal room.
    await client.leave(ticketInternalRoom(id));
    await this.updateViewers(id, payload, client, () =>
      this.viewers.leave(id, client.id),
    );
  }

  /**
   * Applies a change to a ticket's viewers and, when it changed something,
   * sends every replica's agents in `ticket:{id}:internal` the new list as
   * `ticket:viewers`, names from one `ListUsersByIds`. End users never join
   * that room.
   *
   * Never fails the caller: who else is looking is the least of what this
   * socket does, as presence is.
   */
  private async updateViewers(
    ticketId: string,
    payload: JwtPayload,
    client: Socket,
    change: () => Promise<boolean>,
  ): Promise<void> {
    try {
      if (!(await change())) return;

      const ids = await this.viewers.viewerIds(ticketId);
      const names = await this.references.userNames(
        this.requestContext(client, payload),
        ids,
      );
      // Checked last, after the awaits: shutdown may have begun since.
      if (this.closing) return;
      this.broadcastToRoom(ticketInternalRoom(ticketId)).emit(
        REALTIME_EVENTS.ticketViewers,
        {
          success: true,
          message: 'Viewers changed',
          data: {
            ticketId,
            viewers: ids.map((id) => ({
              id,
              fullName: names.get(id)?.fullName ?? null,
            })),
          },
        } satisfies WsResponse<TicketViewersPayload>,
      );
    } catch (error) {
      this.logger.warn(
        `Ticket viewers not updated for ${ticketId}: ${formatErrorMsg(error)}`,
      );
    }
  }

  /**
   * `message:send`.
   *
   * **A transport, not a second write path.** This calls the SAME
   * `MessagesService.create` the HTTP controller calls, so the two-write
   * `invokeAi` path, `ticket.message_created`, the audit row and the
   * notification producer all come along unchanged.
   *
   * Three things this owns that the controller does not:
   *
   *   1. Building a `RequestContext` from the socket rather than a request.
   *   2. Acking to the sender, so the client can clear its pending state.
   *   3. **NOT emitting `message:new`.** The NATS consumer already does that
   *      for every path; emitting here too double-delivers to the room,
   *      including the sender. That is the mistake that looks like a feature —
   *      "send it straight back for latency" — and it is why the ack carries
   *      the message id and nothing else.
   *
   * See `docs/decisions/0011-websocket-is-a-transport.md`.
   */
  @SubscribeMessage(CLIENT_EVENTS.messageSend)
  async handleMessageSend(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<MessageSendAckPayload>> {
    // **Every refusal returns in the ACK rather than throwing**.
    //
    // The ack is what lets the client clear its pending state, and a refused
    // send is exactly when clearing matters most. A thrown `WsException` leaves
    // Socket.IO's ack callback uncalled, so the client's spinner runs forever
    // and its retry never fires — the message simply disappears from the user's
    // point of view. The `exception` frame the filter emits is not a substitute:
    // the client is awaiting THIS call.
    return this.acknowledge(client, CLIENT_EVENTS.messageSend, () =>
      this.sendMessage(client, body),
    );
  }

  /**
   * `ai:stream:cancel`.
   *
   * Acked, because a client that pressed stop needs to know the stream is
   * actually gone before it re-enables its composer. A cancel for a stream this
   * socket does not own acks `false` rather than erroring: the client's intent
   * — "that stream should not be running" — is satisfied either way, and an
   * error would be indistinguishable from a race with the stream finishing.
   */
  @SubscribeMessage(CLIENT_EVENTS.aiStreamCancel)
  async handleAiStreamCancel(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<AiStreamCancelAckPayload>> {
    return this.acknowledge(client, CLIENT_EVENTS.aiStreamCancel, async () => {
      const payload = this.requireUser(client);
      await this.requireEventBudget(client, CLIENT_EVENTS.aiStreamCancel);

      const streamId = this.requireStreamId(body);

      return {
        success: true,
        message: 'Stream canceled',
        data: {
          canceled: this.aiStreams.stop(
            client,
            streamId,
            this.requestContext(client, payload),
          ),
        },
      };
    });
  }

  /**
   * `typing:start` / `typing:stop`.
   *
   * **Ephemeral, and that word does the work.** No table, no NATS subject, no
   * audit. A typing frame is worth less than the bytes it costs, which is why
   * the design is about not spending anything on it.
   *
   * Three consequences, each visible in the six lines below:
   *
   *   - **`client.to(room)`, not `server.to(room)`** — the sender is excluded.
   *     Echoing a user's own typing back is a frame that can only cause a bug.
   *     Cluster-wide, like {@link broadcastToRoom}: the others in the room may
   *     be on another replica.
   *   - **Throttled to one relay per {@link TYPING_RELAY_INTERVAL_MS} per
   *     (socket, ticket), and dropped SILENTLY.** A refusal would be noise for
   *     something nobody asked to be told about.
   *   - **The frame carries a TTL and the client expires it.** No server-side
   *     timer exists to leak, which is what test 3 asserts.
   *
   * **Internal-note typing does not exist**, deliberately. There is no way to
   * know which composer an agent is typing in, so this only ever means "someone
   * is replying" — inferring internal activity from a keystroke would be a leak
   * of exactly the kind the internal-note fix closed.
   */
  @SubscribeMessage(CLIENT_EVENTS.typingStart)
  async handleTypingStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: unknown,
  ): Promise<void> {
    await this.relayTyping(client, body, true);
  }

  @SubscribeMessage(CLIENT_EVENTS.typingStop)
  async handleTypingStop(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: unknown,
  ): Promise<void> {
    // `typing:stop` is NOT throttled: it is the frame that clears the
    // indicator, and dropping it would leave a stale "typing…" on every peer
    // until the TTL expired. The start frames are the storm; the stop is one.
    await this.relayTyping(client, body, false);
  }

  // -------------------------------------------------------------------------

  /**
   * Who the handshake's access cookie names, and how far to trust it:
   * `verified`; `expired` (the signature verified, so the identity is the
   * server's, though the token can't be used); or `unverified` (no cookie, a
   * bad signature, a malformed token, the wrong key), with the reason.
   */
  private identify(client: Socket): HandshakeIdentity {
    const rawCookie = client.handshake.headers.cookie;
    if (!rawCookie) {
      return { kind: 'unverified', reason: 'No cookies in handshake' };
    }

    const token = rawCookie
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${this.ACCESS_COOKIE_NAME}=`))
      ?.slice(this.ACCESS_COOKIE_NAME.length + 1);

    if (!token) return { kind: 'unverified', reason: 'Access token missing' };

    let payload: MaybeJwtPayload;
    try {
      payload = this.jwtService.verify<MaybeJwtPayload>(token);
    } catch (error) {
      // jsonwebtoken checks the signature before the expiry, so an expired
      // token's claims are ones this gateway's key signed.
      if (error instanceof TokenExpiredError) {
        const expired = this.jwtService.decode<MaybeJwtPayload | null>(token);
        if (expired && isFullJwtPayload(expired)) {
          return { kind: 'expired', payload: expired };
        }
      }
      return {
        kind: 'unverified',
        reason: formatErrorMsg(error),
      };
    }

    // A 2FA CHALLENGE token proves a password and nothing else. It is signed by
    // a different keypair so it should already have failed verification — this
    // is the same belt-and-braces check `JwtStrategy.validate` keeps, and for
    // the same reason: the failure it guards against is a half-authenticated
    // caller holding a full session, which is severe and silent.
    if (!isFullJwtPayload(payload)) {
      return {
        kind: 'unverified',
        reason: 'Two-factor challenge is not complete',
      };
    }

    return { kind: 'verified', payload };
  }

  /**
   * Refuses a write from a tenant whose lifecycle state forbids writing
   * (suspended for non-payment, frozen, closed), with the refusal HTTP gives:
   * the HTTP gate is an interceptor, and a socket frame reaches no
   * interceptor of ours (see `isSocketFrame`). A Super Admin belongs to no
   * tenant and passes, as over HTTP.
   */
  private async requireWritableOrganization(
    payload: JwtPayload,
  ): Promise<void> {
    if (payload.isSuperAdmin || !payload.organizationId) return;

    const refusal = organizationRefusal(
      await this.organizationStatus.get(payload.organizationId),
      OrgAccess.WRITE,
    );
    if (refusal) throw refusal;
  }

  /** The verified payload this socket authenticated with. */
  private requireUser(client: Socket): JwtPayload {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    const payload = client.data.user as JwtPayload | undefined;
    // Unreachable while `handleConnection` disconnects on failure — kept
    // because "unreachable" depends on that method staying correct, and the
    // cost of being wrong is an unauthenticated caller reaching a handler.
    if (!payload) throw new WsException('Unauthorized client');

    return payload;
  }

  /**
   * Runs an ack-based handler, turning a refusal into a failure ACK.
   *
   * Same `ErrorResponse` envelope the exception filter emits and every REST
   * error uses, so a client parses one shape rather than three. See
   * `handleMessageSend` for why the ack rather than an `exception` frame.
   */
  private async acknowledge<T>(
    client: Socket,
    event: ClientEvent,
    run: () => Promise<WsResponse<T>>,
  ): Promise<WsAck<T>> {
    try {
      return await run();
    } catch (error) {
      // The envelope and mapping HTTP uses (`wsRefusal`): a peer's gRPC error
      // gets HTTP's status and client-safe text, never the peer's address.
      const refusal = wsRefusal(error, {
        path: client.nsp?.name ?? '/',
        isProduction: this.isProduction,
        logger: this.logger,
        context: event,
      });

      // Logged here because the exception filter never sees it — the throw is
      // caught, so an unexpected failure would otherwise be invisible.
      //
      // The event is a PARAMETER rather than a constant: three handlers share
      // this helper, and naming one of them here reported a refused
      // `presence:update` as a refused `message:send` — misdirection at exactly
      // the moment someone is reading the log to find out what was refused.
      this.logger.warn(
        `${event} refused for socket ${client.id}: ${refusal.error}`,
      );

      return refusal;
    }
  }

  /**
   * A `RequestContext` from a socket rather than an HTTP request.
   *
   * The verified JWT payload plus the observed origin, which is exactly what the
   * HTTP path packs — so ticket-service applies the same tenant filter and
   * writes the same audit origin whether the write arrived over a socket or a
   * request.
   */
  private requestContext(client: Socket, payload: JwtPayload): RequestContext {
    return {
      ...payload,
      ip: socketIp(client),
      userAgent: (client.handshake.headers['user-agent'] as string) ?? '',
    };
  }

  /**
   * Validates a socket frame against a DTO, by hand.
   *
   * **Not because the global `ValidationPipe` cannot see socket frames — it
   * can.** The reason is what happens when validation FAILS: a pipe rejects
   * before the handler body runs, so the throw never reaches
   * {@link acknowledge} and never becomes a failure ack. Socket.IO's ack
   * callback is then never invoked, the client's spinner runs forever and its
   * retry never fires. The `exception` frame the filter emits is no substitute,
   * because the client is awaiting THIS call.
   *
   * Two smaller reasons a DTO-typed parameter does not fit either way:
   * `ticket:join` and the typing frames accept a BARE STRING as well as an
   * object, which no DTO class expresses; and four of the seven handlers return
   * `void`, so only three are bound by the ack contract at all.
   *
   * `VALIDATION_PIPE_OPTIONS` is the HTTP configuration itself.
   */
  private async validateBody<T extends object>(
    Dto: new () => T,
    body: unknown,
  ): Promise<T> {
    // The HTTP body rules: no primitive is converted (`'yes'` isn't a
    // boolean), and the pipe's own options.
    const instance = plainToInstance(Dto, body ?? {});

    const errors = await validate(instance, VALIDATION_PIPE_OPTIONS);

    if (errors.length > 0) {
      // The first constraint message, not the whole tree: a socket error frame
      // is read by a developer in a console, and the full nested structure is
      // less useful than the one sentence naming the offending field. A null
      // is refused for being null (`@OptionalNonNull`), as over HTTP, whatever
      // else its type check says.
      const first = errors[0];
      const detail =
        first.constraints?.notNull ??
        Object.values(first.constraints ?? {})[0] ??
        `${first.property} is invalid`;

      throw new WsException(detail);
    }

    return instance;
  }

  /**
   * Spends one unit of this event's budget, or refuses the frame.
   *
   * **Throws rather than returning false.** Every caller here wants the client
   * told: a refused join or send that returned silently would leave the UI
   * waiting for an ack that never comes, which is worse than an error. The two
   * handlers that want silent drops (typing) call `wsThrottler.allowEvent`
   * directly and ignore the answer.
   */
  private async requireEventBudget(
    client: Socket,
    event: ClientEvent,
  ): Promise<void> {
    const { limit, ttlMs } = WS_EVENT_LIMITS[event];

    if (!(await this.wsThrottler.allowEvent(client, event, limit, ttlMs))) {
      throw new WsException('Too many requests');
    }
  }

  /**
   * A message body is whatever the client sent — there is no ValidationPipe on
   * a socket frame unless one is wired per handler, so the id is checked here
   * rather than trusted into a database query.
   */
  private requireTicketId(value: unknown): string {
    const id =
      typeof value === 'string'
        ? value
        : typeof value === 'object' && value !== null // NOSONAR
          ? (value as { ticketId?: unknown }).ticketId
          : undefined;

    if (typeof id !== 'string' || !isUUID(id)) {
      throw new WsException('A valid ticketId is required');
    }

    return id;
  }

  /**
   * The presence floor a new connection sets.
   *
   * `online` ONLY if nothing is recorded — an existing `busy` survives a new
   * tab, because a user who declared themselves busy did not stop being busy by
   * opening a window. And the frame goes out only when this connection
   * changed the state, for the same reason `presence:update` is
   * transition-only.
   */
  private async announceConnected(payload: JwtPayload): Promise<void> {
    if (!payload.organizationId) return;

    try {
      // Only the transition this connection made: `online` when nothing was
      // recorded. A state read first can be stale by the time the connection
      // is recorded, and announcing it repeated another socket's update.
      const state = await this.presence.onConnect(
        payload.organizationId,
        payload.sub,
      );

      if (state) {
        this.emitPresence(payload.organizationId, payload.sub, state);
      }
    } catch (error) {
      // Never fails the connection. Presence is the least important thing this
      // socket does, and a Redis blip must not cost a user their real-time
      // ticket updates.
      this.logger.warn(
        `Presence announce failed for ${payload.sub}: ${formatErrorMsg(error)}`,
      );
    }
  }

  /**
   * Fanned to `org:{organizationId}`.
   *
   * Not a ticket room, which is far too narrow to be useful: presence answers
   * "who is around right now?", and the people asking are colleagues who have
   * not joined any particular thread. Not a department room either, which misses
   * the cross-department queues where the question actually comes up.
   */
  private emitPresence(
    organizationId: string,
    userId: string,
    state: PresenceState,
  ): void {
    this.broadcastToRoom(orgRoom(organizationId)).emit(
      REALTIME_EVENTS.presence,
      {
        success: true,
        message: 'Presence changed',
        data: { userId, state },
      } satisfies WsResponse<PresencePayloadDto>,
    );
  }

  private async sendMessage(
    client: Socket,
    body: unknown,
  ): Promise<WsResponse<MessageSendAckPayloadDto>> {
    const payload = this.requireUser(client);
    await this.requireEventBudget(client, CLIENT_EVENTS.messageSend);
    await this.requireWritableOrganization(payload);

    const dto = await this.validateBody(MessageSendDto, body);

    // `canWrite`, NOT `canRead`. A `ticket.read.all` holder may
    // watch any thread in the tenant and post into none of them.
    //
    // Note what this check is FOR: ticket-service re-validates on its own, so
    // removing it would not open a hole — it would produce a gRPC error where an
    // ack should be. It exists for the error, not for the security.
    if (!(await this.ticketAccess.canWrite(dto.ticketId, payload, client))) {
      throw new WsException('No ticket with that id');
    }

    const { message, skippedAttachments } = await this.messages.create(
      dto.ticketId,
      {
        content: dto.content,
        isInternalNote: dto.isInternalNote ?? false,
        // **Always false, even when the client asked for AI** — see
        // `startAnswerStream` below. Forwarding the flag would make
        // ticket-service run its own unary `Draft` and append a SECOND reply,
        // so one question would produce two answers: one streamed here, one
        // not. This path takes the AI over; it does not add to it.
        invokeAi: false,
        // Bound as the message is written, so the stream opened below sees them
        // This handler is the one place where the write and the
        // answer are close enough together for the ordering to matter.
        attachments: dto.attachments,
        clientMessageId: dto.clientMessageId,
      },
      this.requestContext(client, payload),
      { answerStreams: dto.invokeAi === true },
    );

    // **The AI answer STREAMS from here rather than from ticket-service** —
    //
    //
    // Only for a socket: the HTTP twin still uses ticket-service's unary path,
    // because a request has nowhere to stream to.
    //
    // Deliberately not awaited: the ack means "your message was stored", which
    // is already true. Waiting for the generation would put the whole answer
    // latency back into the ack — the exact latency streaming exists to hide.
    const streamId = dto.invokeAi
      ? await this.startAnswerStream(
          client,
          dto.ticketId,
          dto.content,
          payload,
          // The message just written, so its attachments can reach the model —
          // Passed rather than looked up: this handler already holds
          // the id, and re-reading the ticket's newest row would race with a
          // second message arriving between the write and the stream.
          message.id,
        )
      : undefined;

    // The ack, and nothing more besides the stream handle. A duplicate
    // `clientMessageId` returns the ORIGINAL message id here rather than an
    // error — the client's intent was satisfied, and an error would make it
    // retry again.
    return {
      success: true,
      message: 'Message sent',
      // **On the ack, not as a separate frame.** A file that did not confirm is
      // an outcome of THIS send, and the client is already awaiting this
      // response. `ai:stream:attachments-skipped` answers a
      // different question (the model could not read it) and would be the wrong
      // channel for "it was never attached".
      data: { messageId: message.id, streamId, skippedAttachments },
    };
  }

  /**
   * Opens the answer stream, and never fails the send because of it.
   *
   * The user's message is already committed. An unreachable rag-service is a
   * MISSING SECOND MESSAGE, not a failed write — the same trade ticket-service
   * makes on the unary path, kept identical here so the two behave the same
   * when the AI is down.
   */
  private async startAnswerStream(
    client: Socket,
    ticketId: string,
    content: string,
    payload: JwtPayload,
    messageId: string,
  ): Promise<string | undefined> {
    try {
      return await this.aiStreams.start(
        client,
        ticketId,
        content,
        this.requestContext(client, payload),
        messageId,
      );
    } catch (error) {
      this.logger.error(
        `Answer stream failed to start for ticket ${ticketId}: ${formatErrorMsg(error)}`,
      );
      return undefined;
    }
  }

  private requireStreamId(value: unknown): string {
    const id =
      typeof value === 'string'
        ? value
        : typeof value === 'object' && value !== null // NOSONAR
          ? (value as { streamId?: unknown }).streamId
          : undefined;

    if (typeof id !== 'string' || !isUUID(id)) {
      throw new WsException('A valid streamId is required');
    }

    return id;
  }

  private async relayTyping(
    client: Socket,
    body: unknown,
    isTyping: boolean,
  ): Promise<void> {
    const payload = this.requireUser(client);
    const event = isTyping
      ? CLIENT_EVENTS.typingStart
      : CLIENT_EVENTS.typingStop;

    const { limit, ttlMs } = WS_EVENT_LIMITS[event];
    // Silent, unlike every other handler: `allowEvent` is consulted and its
    // answer simply ends the frame. See the class note above.
    if (!(await this.wsThrottler.allowEvent(client, event, limit, ttlMs))) {
      return;
    }

    const ticketId = this.requireTicketId(body);

    // **Membership is the authorization.** A socket can only reach a room it
    // was admitted to at join time, so a client emitting typing for a ticket it
    // never joined broadcasts into a room it is not in — which reaches nobody.
    // No extra check is needed and adding one would cost a gRPC call per
    // keystroke.
    if (!client.rooms.has(ticketRoom(ticketId))) return;

    if (isTyping && !this.mayRelayTyping(client, ticketId)) return;

    client.to(ticketRoom(ticketId)).emit(REALTIME_EVENTS.typing, {
      success: true,
      message: isTyping ? 'Typing' : 'Stopped typing',
      data: {
        ticketId,
        userId: payload.sub,
        isTyping,
        // The client expires it. See `TYPING_TTL_MS`.
        ttlMs: TYPING_TTL_MS,
      },
    } satisfies WsResponse<TypingPayloadDto>);
  }

  /**
   * The relay gate: at most one `typing:start` per interval per (socket, ticket).
   *
   * **Kept on the SOCKET, not in a service-level map.** `client.data` dies with
   * the connection, so a disconnect leaves nothing to clean up and nothing to
   * leak — which is what its test asserts. A `Map` keyed by socket id in a
   * provider would need a `handleDisconnect` to prune it, and the entry for a
   * socket on a pod that crashed would never be pruned at all.
   *
   * A timestamp rather than a timer for the same reason: there is nothing to
   * cancel.
   */
  private mayRelayTyping(client: Socket, ticketId: string): boolean {
    const seen = socketStore<Record<string, number>>(
      client,
      'typingAt',
      () => ({}),
    );
    const now = Date.now();

    if (now - (seen[ticketId] ?? 0) < TYPING_RELAY_INTERVAL_MS) return false;

    seen[ticketId] = now;
    return true;
  }

  /**
   * Emits to one room, on THIS replica's sockets only — for an event that
   * arrived over NATS.
   *
   * One of three ways this process emits to a room, and the rule picks it:
   *
   * - **arrived over NATS → `relayToRoom` / {@link relayToRooms}.** Every
   *   replica receives every NATS event, and every client is connected to
   *   exactly one replica, so each replica delivering to its own sockets
   *   delivers each event exactly once. A cluster-wide emit here delivers it
   *   once per replica.
   * - **started on this replica, for everyone in a room →
   *   {@link broadcastToRoom}.** Only this replica has it, so it must cross
   *   the Redis adapter to reach sockets on the others. Presence.
   * - **started by one socket, for the others in its room →
   *   `client.to(room)`.** Cluster-wide like a broadcast, with the sender
   *   excluded. Typing.
   *
   * Returns the room-scoped emitter rather than the server, so a caller cannot
   * accidentally emit to every connected socket — `server.emit()` is one
   * missing `.to()` away, and a single-client test cannot tell the difference.
   *
   * @example this.gateway.relayToRoom(orgRoom(event.organizationId)).emit(REALTIME_EVENTS.ticketCreated, event)
   */
  relayToRoom(room: RealtimeRoom) {
    return this.server.local.to(room);
  }

  /**
   * Emits to one room across EVERY replica — for an event that started on this
   * one.
   *
   * The second of the three ways; {@link relayToRoom} states the rule. Used for
   * an event only this replica knows about, such as a presence change on a
   * socket connected here. An event that arrived over NATS must not use it:
   * every replica received that event, so each would broadcast it and every
   * client would get one frame per replica.
   */
  broadcastToRoom(room: RealtimeRoom) {
    return this.server.to(room);
  }

  /**
   * Counts one relayed event.
   *
   * Labeled by the NATS pattern the consumer relayed (`ticket.updated`), and
   * only that. The patterns are fixed vocabularies, so the cardinality is their
   * size; adding the ticket or the recipient would make it unbounded, which is
   * the trap presence is entirely about.
   */
  countEvent(event: RelayedPattern): void {
    this.metrics.websocketEvents.inc({ event });
  }

  /**
   * ONE emit addressing several rooms, on this replica's sockets only — for an
   * event that arrived over NATS.
   *
   * {@link relayToRoom} with several rooms, and not a convenience wrapper around
   * a loop. Socket.IO deduplicates recipients WITHIN a single emit and not
   * across separate ones, so a socket in two of these rooms — the uploader who
   * is also in the document's department, which is the common case — receives
   * one frame here and two from `rooms.forEach(r => relayToRoom(r).emit())`.
   * A client rendering one toast per frame renders two.
   */
  relayToRooms(rooms: RealtimeRoom[]) {
    return this.server.local.to(rooms);
  }
}

/**
 * `connection:refused` for a workspace whose status refuses reads:
 * `ORGANIZATION_UNAVAILABLE`, the gate's sentence, and the status (absent for
 * a closed workspace, as over HTTP).
 */
function organizationRefusedFrame(
  refusal: HttpException,
): WsRefusal<ConnectionRefusedPayloadDto> {
  const { details } = refusal as {
    details?: { organizationStatus?: OrgStatus };
  };

  return {
    success: false,
    message: refusal.message,
    data: {
      code: CONNECTION_REFUSED_CODES.organizationUnavailable,
      ...(details?.organizationStatus && {
        organizationStatus: details.organizationStatus,
      }),
    },
  };
}
