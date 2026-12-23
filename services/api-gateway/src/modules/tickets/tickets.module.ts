import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { TicketsController } from './tickets.controller';
import { TicketsGrpcClient } from './tickets-grpc.client';
import { TicketsService } from './tickets.service';
import { AssignmentsGrpcClient } from './assignments-grpc.client';
import { AssignmentsService } from './assignments.service';
import { MessagesGrpcClient } from './messages-grpc.client';
import { MessagesService } from './messages.service';
import { MessagesController } from './messages.controller';
import { AttachmentsController } from './attachments.controller';
import { AiGrpcClient } from './ai-grpc.client';
import { AiService } from './ai.service';
import { AiController } from './ai.controller';
import { TicketsResolver } from './tickets.resolver';
import { TicketMessagesResolver } from './ticket-messages.resolver';
import { IngestionGrpcModule } from '../../common/grpc/ingestion-grpc.module';
import { RedisModule } from '../../common/redis/redis.module';
import { AnswerClaimsService } from './answer-claims.service';
import { CacheModule } from '../../common/cache/cache.module';
import { TicketReferences } from './ticket-references.service';

/**
 * Imports AuthModule for `JwtAuthGuard` and the `JwtModule` it needs — a guard
 * applied with `@UseGuards(Class)` is instantiated by the module declaring the
 * CONTROLLER, so `JwtService` has to resolve in this injector.
 *
 * `TICKET_GRPC_CLIENT` needs no import: `TicketGrpcModule` is `@Global`,
 * because Domain B's surface spans several gateway modules and every one of
 * them must share the single channel to ticket-service.
 */
@Module({
  // For `AnalyticsService`: the export lifecycle is shared across all three
  // export routes, and this module owns one of them.
  imports: [
    AuthModule,
    AnalyticsModule,
    IngestionGrpcModule,
    CacheModule,
    RedisModule,
  ],
  controllers: [
    TicketsController,
    MessagesController,
    AttachmentsController,
    AiController,
  ],
  providers: [
    TicketsGrpcClient,
    TicketsService,
    AssignmentsGrpcClient,
    AssignmentsService,
    MessagesGrpcClient,
    MessagesService,
    AnswerClaimsService,
    AiGrpcClient,
    AiService,
    TicketsResolver,
    TicketMessagesResolver,
    TicketReferences,
  ],
  // `MessagesService` rather than `MessagesGrpcClient`: the realtime gateway and
  // the chat controller both write messages through the service, and the client
  // is now reachable only from inside it.
  exports: [
    TicketsService,
    AssignmentsService,
    MessagesService,
    AnswerClaimsService,
    AiService,
    TicketReferences,
  ],
})
export class TicketsModule {}
