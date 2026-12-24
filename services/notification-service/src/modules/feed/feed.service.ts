import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  CallerContext,
  NOTIFICATION_TYPE_VALUES,
  NotificationPriority,
  NotificationReadPayload,
  NotificationResourceType,
  NotificationStateChange,
  NOTIFICATION_FEED_LIMIT,
} from '@synapsedesk/contracts';
import { requireActor, requireTenant } from '@synapsedesk/nest-common';
import {
  ListNotificationsRequest,
  ListNotificationsResponse,
  MarkReadRequest,
  MarkReadResponse,
  NotificationIdRequest,
  fromProtoNotificationResourceType,
  fromProtoNotificationType,
} from '@synapsedesk/grpc-proto';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationRealtimePublisher } from '../realtime/notification-realtime.publisher';
import { cursorPredicate, decodeCursor, encodeCursor } from './feed.cursor';
import { mapKnownRows } from '../../common/utils/known-rows';
import { toNotificationResponse } from './feed.mapper';

/** An unread total, and the database's time of the statement that counted it. */
export type UnreadCount = { count: number; countedAt: string };

/** How far ahead of this process's clock a mark-all `before` may be. */
const MAX_BEFORE_SKEW_MS = 60_000;

/**
 * The personal inbox.
 *
 * **Every method is SELF-scoped**, filtered by `recipientId = ctx.sub` and
 * never by a request field. There is no admin read-someone-else's-inbox path
 * and there should not be one: the feed is a personal inbox, and anything a
 * supervisor legitimately needs is in `audit_logs`.
 *
 * The scoping is applied at the START of each method rather than trusted to a
 * guard, because the guard would live at the gateway and this service is also
 * reachable from inside the mesh.
 */
@Injectable()
export class FeedService {
  private readonly logger = new Logger(FeedService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: NotificationRealtimePublisher,
  ) {}

  async list(
    request: ListNotificationsRequest,
    context: CallerContext,
  ): Promise<ListNotificationsResponse> {
    const recipientId = requireActor(context);
    const take = clampLimit(request.limit);
    const cursor = decodeCursor(request.cursor);

    const rows = await this.prisma.scoped(context).notification.findMany({
      where: {
        ...this.baseFilter(recipientId, request),
        ...(cursor ? cursorPredicate(cursor) : {}),
      },
      // The tie-break must be in the ORDER BY as well as in the predicate.
      // Ordering by `created_at` alone lets Postgres return rows sharing a
      // timestamp in any order it likes, and then the cursor's `id < …` clause
      // drops whichever ones it decided to put first.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      // One extra, so "is there more?" is answered without a second COUNT over
      // the same predicate — and a count would be wrong the moment a row
      // arrived between the two queries anyway.
      take: take + 1,
    });

    const hasMore = rows.length > take;
    const items = hasMore ? rows.slice(0, take) : rows;
    const last = items.at(-1);

    return {
      items: mapKnownRows(
        items,
        toNotificationResponse,
        this.logger,
        'notification',
      ),
      // Absent on the last page, so a client stops rather than polling a
      // cursor that returns nothing forever.
      nextCursor:
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : undefined,
      hasMore,
    };
  }

  /**
   * The badge, and it is polled far more often than the feed is read.
   *
   * A `count` over the partial index `(recipient_id) WHERE read_at IS NULL AND
   * archived_at IS NULL` — which is why that index exists and why the seeder
   * applies it. Without it this degrades into a scan of every notification the
   * user has ever received, and nothing surfaces that except latency.
   */
  async unreadCount(context: CallerContext): Promise<UnreadCount> {
    return this.countUnread(context);
  }

  /**
   * The unread total and when it was counted, in ONE statement:
   * `statement_timestamp()` is the moment this statement's view of the data
   * was taken (READ COMMITTED takes one per statement), so a later
   * `countedAt` counted a later state. Not `now()`, the transaction's start,
   * and not this process's clock. The bell keeps the newest count it's given,
   * whichever way it arrives (an answer, a refetch, a push).
   *
   * Leaves out what {@link list} leaves out: a row whose type, priority or
   * resource type this build doesn't know, which nobody could open to clear.
   */
  private async countUnread(context: CallerContext): Promise<UnreadCount> {
    // Microseconds, in UTC, at a fixed width: two counts a millisecond apart
    // still order, and comparing the strings compares the times.
    const [row] = await this.prisma.scoped(context).$queryRaw<
      { count: number; counted_at: string }[]
    >`
      SELECT count(*)::int AS "count",
        to_char(
          statement_timestamp() AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        ) AS "counted_at"
      FROM "notifications"
      WHERE "organization_id" = ${requireTenant(context)}::uuid
        AND "recipient_id" = ${requireActor(context)}::uuid
        AND "read_at" IS NULL
        AND "archived_at" IS NULL
        AND "type" = ANY(${NOTIFICATION_TYPE_VALUES})
        AND "priority" = ANY(${Object.values(NotificationPriority)})
        AND ("resource_type" IS NULL
          OR "resource_type" = ANY(${Object.values(NotificationResourceType)}))
    `;
    return { count: row.count, countedAt: row.counted_at };
  }

  /**
   * Mark one read. **Idempotent — a double-click is a 200, not a 409.**
   *
   * `updateMany` rather than `update`, and the difference is the security
   * property: `update` with a bare id would touch another user's row, so the
   * recipient has to be in the WHERE clause rather than checked afterwards.
   * A row that does not match produces `count: 0`, which becomes the 404 below.
   */
  async markRead(
    request: NotificationIdRequest,
    context: CallerContext,
  ): Promise<MarkReadResponse> {
    return this.applyState(request.id, context, 'read');
  }

  /**
   * Dismiss. **Hidden from the feed, not deleted** — `expires_at` and the
   * pruning job own deletion, and a user who archives something must still be
   * able to find it with the flag.
   */
  async archive(
    request: NotificationIdRequest,
    context: CallerContext,
  ): Promise<MarkReadResponse> {
    return this.applyState(request.id, context, 'archived');
  }

  /**
   * Bulk read: by ids, by RESOURCE, or ALL of them up to a time. Exactly one
   * form per request; anything else is refused.
   *
   * The resource form is what makes this feature usable rather than annoying:
   * opening ticket #1042 clears all twelve of its notifications in one call
   * instead of leaving the user to dismiss them one at a time, which is the
   * behavior that trains people to ignore the badge entirely.
   */
  async markManyRead(
    request: MarkReadRequest,
    context: CallerContext,
  ): Promise<MarkReadResponse> {
    const recipientId = requireActor(context);
    const ids = request.ids ?? [];
    const resourceType = fromProtoNotificationResourceType(
      request.resourceType,
    );

    // Set but unmappable is a REFUSAL, not an absent filter. Falling through to
    // `undefined` would turn "clear the notifications for this resource" into
    // "clear them for every resource", which is the one reading of a bad
    // request that must never be guessed at.
    if (request.resourceType && !resourceType) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'Unrecognized resourceType',
      });
    }

    const byResource = Boolean(request.resourceType || request.resourceId);
    const forms = [ids.length > 0, byResource, Boolean(request.all)];

    if (
      forms.filter(Boolean).length !== 1 ||
      (byResource && !(resourceType && request.resourceId)) ||
      Boolean(request.all) !== Boolean(request.before)
    ) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message:
          'Provide exactly one of: ids, resourceType with resourceId, or all with before',
      });
    }

    if (request.before) {
      return this.markAllRead(recipientId, request.before, context);
    }

    const where: Prisma.NotificationWhereInput = {
      recipientId,
      readAt: null,
      ...(ids.length > 0 ? { id: { in: ids } } : {}),
      ...(byResource
        ? {
            resourceType,
            resourceId: request.resourceId,
          }
        : {}),
    };

    // The ids BEFORE the update, so the realtime payload can name them. After
    // the update they no longer match `readAt: null` and the query returns
    // nothing — the mistake that makes a second tab update silently do nothing.
    const db = this.prisma.scoped(context);
    const affected = await db.notification.findMany({
      where,
      select: { id: true },
    });

    const { count } = await db.notification.updateMany({
      where,
      data: { readAt: new Date() },
    });

    return this.respond(
      context,
      recipientId,
      count,
      affected.map((row) => row.id),
      'read',
    );
  }

  /**
   * Everything {@link countUnread} counts that arrived up to `before`, so a
   * notification newer than the count the person saw stays unread.
   *
   * The event names no ids: a client refetches its lists on it.
   */
  private async markAllRead(
    recipientId: string,
    before: string,
    context: CallerContext,
  ): Promise<MarkReadResponse> {
    const at = Date.parse(before);
    if (Number.isNaN(at) || at > Date.now() + MAX_BEFORE_SKEW_MS) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'before must be a date-time that is not in the future',
      });
    }

    // Raw, so Postgres reads `before` itself: a `Date` would cut it to the
    // millisecond and miss a row the count included.
    const updated = await this.prisma.scoped(context).$executeRaw`
      UPDATE "notifications"
      SET "read_at" = now()
      WHERE "organization_id" = ${requireTenant(context)}::uuid
        AND "recipient_id" = ${recipientId}::uuid
        AND "read_at" IS NULL
        AND "archived_at" IS NULL
        AND "created_at" <= ${before}::timestamptz
    `;

    return this.respond(context, recipientId, updated, [], 'read');
  }

  private async applyState(
    id: string,
    context: CallerContext,
    change: NotificationStateChange,
  ): Promise<MarkReadResponse> {
    const recipientId = requireActor(context);

    const { count } = await this.prisma
      .scoped(context)
      .notification.updateMany({
        where: { id, recipientId },
        data:
          change === 'read'
            ? { readAt: new Date() }
            : // Archiving implies read. A dismissed notification that still
              // counted toward the badge would leave a number the user cannot
              // clear without opening something they deliberately dismissed.
              { archivedAt: new Date(), readAt: new Date() },
      });

    if (count === 0) {
      // **404, not 403**. A 403 confirms the id exists,
      // which turns this endpoint into an oracle for other users' inboxes.
      // Same rule as everywhere else in the system.
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No notification with that id',
      });
    }

    return this.respond(context, recipientId, count, [id], change);
  }

  private async respond(
    context: CallerContext,
    recipientId: string,
    updated: number,
    notificationIds: string[],
    change: NotificationStateChange,
  ): Promise<MarkReadResponse> {
    const { count: unreadCount, countedAt } = await this.countUnread(context);

    if (updated > 0) {
      // So a second tab stops showing a badge the user cleared. `read_at` is
      // per-row rather than per-connection, so without this two open tabs
      // disagree until one of them refreshes.
      const payload: NotificationReadPayload = {
        recipientId,
        notificationIds,
        change,
        unreadCount,
        countedAt,
      };
      this.realtime.publishRead(payload);
    }

    return { updated, unreadCount, countedAt };
  }

  private baseFilter(
    recipientId: string,
    request: ListNotificationsRequest,
  ): Prisma.NotificationWhereInput {
    const type = fromProtoNotificationType(request.type);

    // Same rule as `markMany`, in the opposite direction: an unrecognized
    // filter that degraded to "no filter" would answer a narrow question with
    // the whole feed.
    if (request.type && !type) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'Unrecognized type filter',
      });
    }

    return {
      recipientId,
      ...(type ? { type } : {}),
      ...(request.unreadOnly ? { readAt: null } : {}),
      // Archived rows are excluded BY DEFAULT and included with the flag —
      // the feed is a worklist, and a dismissed notification reappearing in it
      // is the reason people stop dismissing things.
      ...(request.includeArchived ? {} : { archivedAt: null }),
    };
  }
}

/** Bounded, and defaulted when a client sends 0 — proto3 has no "absent" int. */
function clampLimit(limit: number | undefined): number {
  if (!limit || limit <= 0) return NOTIFICATION_FEED_LIMIT.DEFAULT;

  return Math.min(limit, NOTIFICATION_FEED_LIMIT.MAX);
}

export { type NotificationResponse } from '@synapsedesk/grpc-proto';
