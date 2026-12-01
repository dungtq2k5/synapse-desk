import { RedisModule } from '../../common/redis/redis.module';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TicketsModule } from '../tickets/tickets.module';
import { RealtimeGateway } from './realtime.gateway';
import { TicketEventsConsumer } from './ticket-events.consumer';
import { NotificationEventsConsumer } from './notification-events.consumer';
import { DocumentEventsConsumer } from './document-events.consumer';
import { TicketAccessService } from './ticket-access.service';
import { AiStreamService } from './ai-stream.service';
import { PresenceService } from './presence.service';
import { WsThrottlerService } from './ws-throttler.service';
import { RevokedSocketSweep } from './revoked-socket.sweep';
import { TicketViewers } from './ticket-viewers.service';
import { OrganizationStatusConsumer } from './organization-status.consumer';

/**
 * Imports AuthModule for `JwtService` — the handshake verifies the SAME
 * access-token cookie with the SAME RS256 public key the HTTP guards use.
 * A second verification path would be a second thing to keep in step with key
 * rotation, and the one that gets forgotten is the one nobody exercises.
 *
 * The consumers are `controllers` rather than providers: their
 * `@EventPattern` handlers are registered by Nest's transport discovery, which
 * only walks controllers.
 */
@Module({
  // `TicketsModule` for `MessagesService` — `message:send` calls the SAME
  // RPC the HTTP controller calls, so it reuses that client
  // rather than opening a second path to the same write.
  imports: [AuthModule, TicketsModule, RedisModule],
  controllers: [
    TicketEventsConsumer,
    NotificationEventsConsumer,
    DocumentEventsConsumer,
    // Closes a frozen tenant's sockets on this replica.
    OrganizationStatusConsumer,
  ],
  providers: [
    RealtimeGateway,
    TicketAccessService,
    // Holds the `Chat` server-stream per socket. In this module
    // rather than a `ChatModule` because the thing it owns is a SOCKET's
    // lifetime: a stream is cancelled by disconnect, and disconnect is only
    // observable here.
    AiStreamService,
    // Redis-backed rather than in-process. A pod that crashes never
    // sends `disconnect`, so anything derived from disconnect events leaks
    // "online forever"; an expiring key needs no cleanup at all.
    PresenceService,
    WsThrottlerService,
    // Drops a connected socket whose session was revoked since its handshake.
    RevokedSocketSweep,
    // Who else is viewing a ticket, across replicas (`ticket:viewers`).
    TicketViewers,
  ],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
