import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  CallerContext,
  ConfirmAvatarUploadRequest,
  CreateUserRequest,
  CreateUserResponse,
  CurrentUserResponse,
  DeleteUserResponse,
  fromProtoGender,
  fromProtoTimestamp,
  GetUserPermissionsResponse,
  ListPermissionHoldersRequest,
  ListPermissionHoldersResponse,
  ListUsersByIdsRequest,
  type ResolveInboundSenderRequest,
  type ResolveInboundSenderResponse,
  ListUsersByIdsResponse,
  ListUsersRequest,
  ListUsersResponse,
  LockUserRequest,
  LockUserResponse,
  PresignAvatarUploadRequest,
  PresignAvatarUploadResponse,
  ResetUserTwoFactorResponse,
  SetUserDepartmentsRequest,
  SetUserRolesRequest,
  toPageMeta,
  ProtoTimestamp,
  toProtoOrgStatus,
  toProtoTimestamp,
  UserProjection,
  UnlockUserResponse,
  UpdateOwnProfileRequest,
  UpdateUserRequest,
  UserIdRequest,
  UserResponse,
  UserSummaryResponse,
  emptyPage,
  toPrismaPage,
  toSearchFilter,
} from '@synapsedesk/grpc-proto';
import {
  AuditAction,
  AuditResourceType,
  BATCH_ID_LIMIT,
  EmailTemplateName,
  isPlainAddress,
  normalizeBatchIds,
  SupersededReason,
  systemContext,
  SystemRoleName,
  USER_SORTABLE_FIELDS,
  weekdayDateTimeText,
} from '@synapsedesk/contracts';
import {
  exceedsLimit,
  extractEmailDomain,
  extractEmailLocalPart,
  isUniqueConstraintViolation,
  normalizeEmail,
} from '@synapsedesk/core';
import {
  auditChanges,
  AuditPublisher,
  requireActor,
  requireTenant,
  restoreData,
  softDeleteData,
  formatErrorMsg,
  storageClientError,
  inBackground,
} from '@synapsedesk/nest-common';
import { type AnyTransaction, PrismaService } from '../prisma/prisma.service';
import { NotificationPublisher } from '../notifications/notification-publisher.service';
import { RolesService } from '../roles/roles.service';
import { SessionsService } from '../sessions/sessions.service';
import {
  NO_SEATS_MESSAGE,
  noSeats,
  OrganizationsService,
} from '../organizations/organizations.service';
import { StorageReferenceService } from '../storage-client/storage-reference.service';
import {
  NOTIFICATION_RECIPIENT_SELECT,
  toNotificationRecipient,
  toUserResponse,
  toUserSummary,
  toUserSummaryResponse,
  USER_SUMMARY_INCLUDE,
  USER_SUMMARY_SELECT,
  UserSummaryRow,
} from './user.mapper';
import { flattenPermissionCodes } from '../../common/utils';
import { Prisma } from '../../generated/prisma/client';

/**
 * A person's fields that an audit row names but never values (the audit
 * contract's rule for personal data).
 */
const PERSONAL_FIELDS = ['dob', 'gender'] as const;

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditPublisher,
    private readonly notifications: NotificationPublisher,
    private readonly rolesService: RolesService,
    private readonly sessionsService: SessionsService,
    private readonly organizationsService: OrganizationsService,
    private readonly storage: StorageReferenceService,
  ) {}

  /**
   * The SPA's bootstrap call: profile plus everything needed to render its
   * navigation, in one round trip.
   */
  async getCurrentUser(userId: string): Promise<CurrentUserResponse> {
    const user = await this.prisma.unscoped('own account').user.findFirst({
      where: { id: userId, deletedAt: null },
      include: {
        organization: true,
        userDepartments: {
          where: { department: { deletedAt: null } },
          include: { department: true },
        },
        roles: { include: { permissions: true } },
      },
    });
    if (!user) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'User not found',
      });
    }

    // No CallerContext here — the gateway calls this DURING token
    // verification, before one exists. See `resolveOwnReadUrls`.
    const avatarUrls = await this.storage.resolveOwnReadUrls(
      user.avatarUrl ? [user.avatarUrl] : [],
      user.organizationId,
      user.id,
    );

    return {
      user: toUserResponse(user, avatarUrls),
      permissionCodes: flattenPermissionCodes(user.roles),
      departmentIds: user.userDepartments.map((ud) => ud.departmentId),
      hasPassword: user.passwordHash !== null,
      // UNSPECIFIED for a Super Admin, who has no organization.
      organizationStatus: toProtoOrgStatus(user.organization?.status),
      organizationName: user.organization?.name,
      isSuperAdmin: user.isSuperAdmin,
    };
  }

  /**
   * Own profile. The set of writable fields is the security decision here, and
   * it lives in the proto message — `email`, `phoneNumber`, `isEmailVerified`,
   * `isLocked`, roles and departments are all deliberately absent.
   */
  async updateOwnProfile(
    request: UpdateOwnProfileRequest,
    context: CallerContext,
  ): Promise<UserResponse> {
    const userId = requireActor(context);
    const data = this.toProfileData(request);
    const own = this.prisma.unscoped('own account').user;
    const existing = await own.findUniqueOrThrow({ where: { id: userId } });

    const user = await own.update({ where: { id: userId }, data });

    this.audit.record(context, {
      action: AuditAction.USER_UPDATED,
      resourceType: AuditResourceType.USER,
      // Actor and target are the same row here, and both are recorded anyway —
      // a later query for "everything done TO this user" must find it.
      resourceId: userId,
      metadata: {
        self: true,
        ...auditChanges(data, existing, user, { personal: PERSONAL_FIELDS }),
      },
    });

    return toUserResponse(user, await this.resolveAvatarUrls([user], context));
  }

  // -------------------------------------------------------------------------
  // Read
  // -------------------------------------------------------------------------

  async listUsers(
    request: ListUsersRequest,
    context: CallerContext,
  ): Promise<ListUsersResponse> {
    const page = request.page ?? emptyPage();
    const { skip, take, orderBy } = toPrismaPage(page, USER_SORTABLE_FIELDS);

    const search = toSearchFilter(page.searchTerm);
    requireActor(context);
    const where: Prisma.UserWhereInput = {
      deletedAt: null,
      ...(request.includeDeleted ? { deletedAt: undefined } : {}),
      ...(request.departmentId
        ? { userDepartments: { some: { departmentId: request.departmentId } } }
        : {}),
      ...(request.roleId ? { roles: { some: { id: request.roleId } } } : {}),
      ...(request.isLocked !== undefined ? { isLocked: request.isLocked } : {}),
      ...(search ? { OR: [{ fullName: search }, { email: search }] } : {}),
    };

    const [items, totalItems] = await Promise.all([
      this.prisma.scoped(context).user.findMany({
        where,
        include: USER_SUMMARY_INCLUDE,
        orderBy,
        skip,
        take,
      }),
      this.prisma.scoped(context).user.count({ where }),
    ]);

    // ONE storage call for the whole page, not one per row — the N+1 the
    // batched `getSignedReadUrls` exists to prevent.
    //
    // The arrow is required, not style: `items.map(toUserSummaryResponse)`
    // would hand the array INDEX to the second parameter.
    const avatarUrls = await this.resolveAvatarUrls(items, context);

    return {
      items: items.map((item) => toUserSummaryResponse(item, avatarUrls)),
      meta: toPageMeta(page, totalItems, items.length),
    };
  }

  async getUser(
    request: UserIdRequest,
    context: CallerContext,
  ): Promise<UserSummaryResponse> {
    const user = await this.load(request.id, context, { includeDeleted: true });
    return toUserSummaryResponse(
      user,
      await this.resolveAvatarUrls([user], context),
    );
  }

  /**
   * Computed by the SAME function that builds the JWT claim, so the token and
   * this endpoint cannot disagree about what a user may do.
   */
  async getUserPermissions(
    request: UserIdRequest,
    context: CallerContext,
  ): Promise<GetUserPermissionsResponse> {
    // Scoped first, so a foreign id 404s rather than leaking a permission set.
    await this.load(request.id, context, { includeDeleted: true });

    const user = await this.prisma.scoped(context).user.findUnique({
      where: { id: request.id },
      select: { roles: { include: { permissions: true } } },
    });

    return { permissionCodes: flattenPermissionCodes(user?.roles ?? []) };
  }

  /**
   * Everyone in a tenant holding a given permission — the notification
   * AUDIENCE.
   *
   * Resolved HERE because auth-service owns roles and permissions. The producer
   * of a quota alert knows it should reach "whoever can act on this" and cannot
   * know who that is; making it ask would put a cross-service read on a path
   * that is deliberately fire-and-forget, and would duplicate this join in
   * every service that ever notifies anyone.
   *
   * **Deleted and locked users are excluded.** A notification to a deactivated
   * account is a row nobody will ever read and an email to an address that may
   * now belong to someone else.
   */
  async listPermissionHolders(
    request: ListPermissionHoldersRequest,
  ): Promise<ListPermissionHoldersResponse> {
    // Validated rather than left to Prisma, which is what the other 51 RPCs
    // achieve with `requireActor()`. This one has no actor to require — the
    // caller is a background consumer and the tenant is a FIELD — so the check
    // is on the field instead.
    //
    // Without it, an empty `organizationId` reaches a `@db.Uuid` column, the
    // driver raises, Nest wraps it as UNKNOWN, and the gateway would answer 500
    // to something that is plainly a bad request. `contract.e2e-spec` bounds
    // the count of RPCs that do that, and it caught this one on the way in.
    if (!request.organizationId || !request.permissionCode) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'organizationId and permissionCode are both required',
      });
    }

    const users = await this.prisma
      .scoped(systemContext(request.organizationId))
      .user.findMany({
        where: {
          deletedAt: null,
          // A locked account cannot act on the alert, which is the whole point
          // of addressing it by permission.
          //
          // **`isLocked` is the authoritative boolean, and this filter is
          // deliberately NOT temporal**. A `lockedUntil` column
          // does now exist, but it is only an EXPIRY: two mechanisms act on it
          // (a lazy unlock on the login path and the hourly `ExpiredLockSweep`),
          // and both clear `isLocked` when they fire. Reading the expiry here as
          // well would be the 22-call-site version of this change, where each
          // site is a fresh chance to get a boolean wrong in code where wrong
          // means a locked user logs in or an unlocked one cannot.
          //
          // The cost is bounded and known: for up to an hour after expiry a
          // swept-but-not-yet-swept user is missing from this audience. That is
          // the gap the sweep exists to close, and closing it here instead would
          // trade a one-hour delay for a permanent class of bug.
          isLocked: false,
          // `user_roles` and `role_permissions` are IMPLICIT many-to-many
          // relations, so the nesting is user → roles → permissions directly.
          // A join-model shape (`some: { role: {... } }`) compiles against an
          // explicit relation and is a type error here — which is the schema
          // telling the truth about itself.
          roles: {
            some: { permissions: { some: { code: request.permissionCode } } },
          },
          // Narrowed to one DEPARTMENT when the caller asked for it
          // Absent means the whole tenant, which is right for a quota
          // alert (one budget per organization) and wrong for a ticket
          // escalation: every agent in the company hearing about one
          // department's queue is the noise that makes people stop reading.
          ...(request.departmentId
            ? {
                userDepartments: {
                  some: { departmentId: request.departmentId },
                },
              }
            : {}),
        },
        select: NOTIFICATION_RECIPIENT_SELECT,
      });

    return { items: users.map(toNotificationRecipient) };
  }

  /**
   * The OTHER audience kind.
   *
   * A ticket event already knows who the assignee is; resolving `ticket.read`
   * holders instead would tell every agent in the tenant that one of them got a
   * ticket. So this read turns ids into addresses and quiet-hours settings, and
   * decides nothing about who should be notified.
   *
   * **Scoped by organization as well as by id.** A caller supplying an id from
   * another tenant gets nothing rather than a lookup that happens to succeed —
   * the same rule every other read here follows, and the one that matters most
   * on a path whose caller is a background consumer with no user.
   *
   * Deleted and locked users are excluded for the same reason as above: a
   * notification to a deactivated account is a row nobody reads and mail to an
   * address that may now belong to someone else.
   */
  async listUsersByIds(
    request: ListUsersByIdsRequest,
  ): Promise<ListUsersByIdsResponse> {
    if (!request.organizationId) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'organizationId is required',
      });
    }

    // Deduped and capped, properties 3 and 5. The cap judges what
    // was ASKED for rather than what was distinct, or repeating one id 400
    // times bypasses it.
    const { ids: userIds, overLimit } = normalizeBatchIds(request.userIds);

    if (overLimit) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `At most ${BATCH_ID_LIMIT} user ids per call`,
      });
    }

    // An empty request is a valid question with an empty answer, not an error:
    // a producer whose audience filtered down to nobody (everyone was the
    // actor) should not have to special-case the call — property 4.
    if (userIds.length === 0) return { items: [], summaries: [] };

    const summary =
      request.projection === UserProjection.USER_PROJECTION_SUMMARY;

    const where = {
      id: { in: userIds },
      organizationId: request.organizationId,
      // **`includeInactive` decides this, and the two callers want opposite
      // answers**. A notification to a deactivated account is a row
      // nobody reads; a ticket whose assignee was locked this morning still has
      // to render their name, and omitting them shows a blank where "Former
      // employee" belongs.
      ...(request.includeInactive ? {} : { deletedAt: null, isLocked: false }),
    };

    // **Only the requested shape is fetched, and only it is populated.** The
    // notification projection carries `email`, and `email` is precisely what a
    // GraphQL edge must not expose — sending it and trusting the
    // gateway to drop it is one careless mapper away from being a leak.
    //
    // Two queries rather than one with a computed `select`: Prisma types the
    // result FROM the select, so a ternary there collapses both shapes to their
    // intersection and neither mapper type-checks.
    if (summary) {
      const users = await this.prisma
        .scoped(systemContext(request.organizationId))
        .user.findMany({
          where,
          select: USER_SUMMARY_SELECT,
        });

      return { items: [], summaries: users.map(toUserSummary) };
    }

    const users = await this.prisma
      .scoped(systemContext(request.organizationId))
      .user.findMany({
        where,
        select: NOTIFICATION_RECIPIENT_SELECT,
      });

    return { items: users.map(toNotificationRecipient), summaries: [] };
  }

  // -------------------------------------------------------------------------
  // Write
  // -------------------------------------------------------------------------

  /**
   * Creates an account directly, with NO password.
   *
   * `passwordHash` stays null and `isEmailVerified` stays false, which is the
   * honest state: nobody has proved they hold the address, and an
   * admin-chosen password would have to reach the human out of band anyway.
   * They set one through the password-reset flow. For the normal path the
   * gateway prefers `POST /users/invitations`, which mails a token.
   */
  async createUser(
    request: CreateUserRequest,
    context: CallerContext,
  ): Promise<CreateUserResponse> {
    const organizationId = requireTenant(context);
    const actorId = requireActor(context);
    const email = normalizeEmail(request.email);

    const organization = await this.prisma
      .scoped(context)
      .organization.findFirst({
        where: { id: organizationId, deletedAt: null },
        select: { maxAgentSeats: true },
      });
    if (!organization) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'Organization not found',
      });
    }

    try {
      const createdId = await this.prisma
        .scoped(context)
        .$transaction(async (tx) => {
          // The SAME definition of "seats used" the invitation path applies —
          // extracted so a create rejected here cannot contradict what the usage
          // page reports.
          if (
            exceedsLimit(
              (await this.organizationsService.seatsInUse(tx, organizationId)) +
                1,
              organization.maxAgentSeats,
            )
          ) {
            throw noSeats(NO_SEATS_MESSAGE);
          }

          const user = await tx.user.create({
            data: { organizationId, email, fullName: request.fullName },
            select: { id: true },
          });

          const roleIds =
            request.roleIds.length > 0
              ? request.roleIds
              : [await this.rolesService.getEndUserRoleId(tx)];
          await this.rolesService.setUserRoles(tx, user.id, roleIds, context);

          if (request.departmentIds.length > 0) {
            await this.assignDepartments(
              tx,
              user.id,
              request.departmentIds.map((departmentId) => ({
                departmentId,
                isPrimary: departmentId === request.primaryDepartmentId,
              })),
              context,
              actorId,
            );
          }

          return user.id;
        });

      // Read AFTER the transaction, deliberately.
      //
      // `USER_SUMMARY_INCLUDE` pulls three relations, and Prisma's query
      // interpreter loads them CONCURRENTLY. Inside a transaction that means
      // three simultaneous queries on the one connection the transaction has
      // pinned, which pg only tolerates because it queues them — it warns
      // today and removes the queue in pg@9.
      //
      // Outside, they run on the pool where concurrency is the point. It is
      // also simply less work to hold a transaction open for: every statement
      // above is a write, and this is a pure read-back of committed rows.
      const created = await this.prisma.scoped(context).user.findUniqueOrThrow({
        where: { id: createdId },
        include: USER_SUMMARY_INCLUDE,
      });

      this.fireSeatAlarm(organizationId, organization.maxAgentSeats);

      this.audit.record(context, {
        action: AuditAction.USER_CREATED,
        resourceType: AuditResourceType.USER,
        resourceId: created.id,
        metadata: { email: created.email, roleIds: request.roleIds },
      });

      return {
        user: toUserSummaryResponse(
          created,
          await this.resolveAvatarUrls([created], context),
        ),
      };
    } catch (error) {
      // The race the pre-check cannot cover: two concurrent creates of the same
      // address both see it free. `users_org_email_key` is what makes the
      // duplicate impossible; this reports the loser's violation as a conflict.
      if (isUniqueConstraintViolation(error)) {
        throw new RpcException({
          code: status.ALREADY_EXISTS,
          message: 'That address already has an account here',
        });
      }
      throw error;
    }
  }

  async updateUser(
    request: UpdateUserRequest,
    context: CallerContext,
  ): Promise<UserSummaryResponse> {
    const existing = await this.load(request.id, context);
    const phoneNumber =
      request.phoneNumber === undefined
        ? undefined
        : request.phoneNumber.trim() || null;

    // Write, then re-read — see restoreUser for why the include cannot ride
    // along on the write.
    const data: Prisma.UserUpdateInput = {
      ...this.toProfileData(request),
      // Only the OTP flow verifies a number, so a changed or cleared one is
      // unverified; re-saving the same number keeps its verification.
      ...(phoneNumber !== undefined && phoneNumber !== existing.phoneNumber
        ? { phoneNumber, isPhoneVerified: false }
        : {}),
    };
    const user = await this.prisma.scoped(context).user.update({
      where: { id: existing.id },
      data,
      select: {
        id: true,
        fullName: true,
        phoneNumber: true,
        isPhoneVerified: true,
        dob: true,
        gender: true,
      },
    });

    this.audit.record(context, {
      action: AuditAction.USER_UPDATED,
      resourceType: AuditResourceType.USER,
      resourceId: user.id,
      metadata: auditChanges(data, existing, user, {
        personal: PERSONAL_FIELDS,
      }),
    });

    const updated = await this.prisma.scoped(context).user.findUniqueOrThrow({
      where: { id: user.id },
      include: USER_SUMMARY_INCLUDE,
    });

    return toUserSummaryResponse(
      updated,
      await this.resolveAvatarUrls([updated], context),
    );
  }

  /**
   * Deactivate: soft delete AND revoke every session.
   *
   * Without the revocation a deactivated user keeps working until their access
   * token expires — up to 15 minutes of access after being fired, which is the
   * exact window this endpoint exists to close.
   */
  async deleteUser(
    request: UserIdRequest,
    context: CallerContext,
  ): Promise<DeleteUserResponse> {
    const target = await this.load(request.id, context);
    const actorId = requireActor(context);

    await this.assertRemovable(target, actorId, context);

    await this.prisma.scoped(context).$transaction(async (tx) => {
      // Releases the roles first so `user_assigned` reflects reality: a
      // deactivated user is not occupying the role, and leaving the count
      // inflated would block a legitimate role delete forever.
      await this.rolesService.releaseUserRoles(tx, target.id);
      await tx.user.update({
        where: { id: target.id },
        data: softDeleteData(actorId),
      });
    });

    const revokedSessionCount = await this.sessionsService.revokeAllForUser(
      target.id,
    );

    this.audit.record(context, {
      action: AuditAction.USER_DELETED,
      resourceType: AuditResourceType.USER,
      resourceId: target.id,
      metadata: { email: target.email, revokedSessionCount },
    });

    return { revokedSessionCount };
  }

  /**
   * The seat alarm, for a user who just took a seat. Called after the
   * transaction commits, so the count includes them.
   *
   * In the background: an alarm must never fail the write, and a failure names
   * the organization.
   */
  private fireSeatAlarm(organizationId: string, maxAgentSeats: number): void {
    inBackground(
      this.organizationsService
        .alertOnSeats(organizationId, maxAgentSeats)
        .catch((error: unknown) =>
          this.logger.warn(
            `Could not evaluate the seat alarm for ${organizationId}: ${formatErrorMsg(error)}`,
          ),
        ),
    );
  }

  /** Restored users get NO sessions back — they sign in again. */
  async restoreUser(
    request: UserIdRequest,
    context: CallerContext,
  ): Promise<UserSummaryResponse> {
    const organizationId = requireTenant(context);

    const existing = await this.prisma.scoped(context).user.findFirst({
      where: {
        id: request.id,
        deletedAt: { not: null },
      },
      select: { id: true, email: true },
    });
    if (!existing) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No deactivated user with that id',
      });
    }

    try {
      // A restored person takes a seat back, so the same check as an
      // invitation, in the same transaction as the write it guards. The write
      // does NOT carry the include: its relation loads would run concurrently
      // on the transaction's single connection, the pg deprecation. The read
      // below is its own statement.
      const { user, maxAgentSeats } = await this.prisma
        .scoped(context)
        .$transaction(async (tx) => {
          const organization = await tx.organization.findUniqueOrThrow({
            where: { id: organizationId },
            select: { maxAgentSeats: true },
          });
          if (
            exceedsLimit(
              (await this.organizationsService.seatsInUse(tx, organizationId)) +
                1,
              organization.maxAgentSeats,
            )
          ) {
            throw noSeats(NO_SEATS_MESSAGE);
          }
          const restoredUser = await tx.user.update({
            where: { id: existing.id },
            data: restoreData(),
            select: { id: true, email: true },
          });
          return {
            user: restoredUser,
            maxAgentSeats: organization.maxAgentSeats,
          };
        });

      this.fireSeatAlarm(organizationId, maxAgentSeats);

      this.audit.record(context, {
        action: AuditAction.USER_RESTORED,
        resourceType: AuditResourceType.USER,
        resourceId: user.id,
        metadata: { email: user.email },
      });

      const restored = await this.prisma
        .scoped(context)
        .user.findUniqueOrThrow({
          where: { id: user.id },
          include: USER_SUMMARY_INCLUDE,
        });

      return toUserSummaryResponse(
        restored,
        await this.resolveAvatarUrls([restored], context),
      );
    } catch (error) {
      // Clearing `deleted_at` re-enters `users_org_email_key`, which is partial
      // on `deleted_at IS NULL`. Someone may have taken the address in the
      // meantime — a 409 naming the conflict, not a 500.
      if (isUniqueConstraintViolation(error)) {
        throw new RpcException({
          code: status.ALREADY_EXISTS,
          message: `${existing.email} is already in use by another account here`,
        });
      }
      throw error;
    }
  }

  /**
   * Same "otherwise they keep working" reasoning as delete.
   *
   * **`lockedUntil` is optional, and absent means INDEFINITE** — the existing
   * product, unchanged. A temporary lock stores an expiry
   * that two mechanisms act on; nothing about the lock itself differs.
   */
  async lockUser(
    request: LockUserRequest,
    context: CallerContext,
  ): Promise<LockUserResponse> {
    const target = await this.load(request.id, context);
    const actorId = requireActor(context);

    await this.assertRemovable(target, actorId, context);

    const lockedUntil = this.parseLockExpiry(request.lockedUntil);

    await this.prisma.scoped(context).user.update({
      where: { id: target.id },
      // `lockedUntil: null` when absent, not left alone: a re-lock must not
      // inherit an expiry from a previous temporary lock.
      data: { isLocked: true, lockedUntil },
    });

    const revokedSessionCount = await this.sessionsService.revokeAllForUser(
      target.id,
    );

    this.audit.record(context, {
      action: AuditAction.USER_LOCKED,
      resourceType: AuditResourceType.USER,
      resourceId: target.id,
      metadata: {
        reason: request.reason,
        revokedSessionCount,
        // Recorded so "why is this account locked, and was it meant to be
        // permanent?" is answerable months later without reading the row,
        // which by then may have been unlocked and re-locked.
        lockedUntil: lockedUntil?.toISOString() ?? null,
      },
    });

    this.notifications.sendEmail({
      template: EmailTemplateName.SECURITY_ALERT,
      to: target.email,
      data: {
        fullName: target.fullName,
        headline: 'Your account has been locked',
        // **Says when it ends**. For a temporary lock, "until
        // Friday 09:00" is the difference between a support ticket and no
        // support ticket, and the user has no other way to find out.
        detail: lockUntilSentence(request.reason, lockedUntil, target.timezone),
        origin: { ip: context.ip, userAgent: context.userAgent },
      },
    });

    return { revokedSessionCount };
  }

  /**
   * Validates an optional lock expiry.
   *
   * **A past date is rejected rather than accepted.** It would lock and
   * instantly unlock: legal in the database, and incomprehensible to the admin
   * who set it and the user who received the email. Re-checked here as well as
   * at the gateway, because the gateway is not the only possible caller.
   */
  private parseLockExpiry(
    lockedUntil: ProtoTimestamp | undefined,
  ): Date | null {
    if (!lockedUntil) return null;

    const expiry = fromProtoTimestamp(lockedUntil);
    if (!expiry) return null;

    if (expiry.getTime() <= Date.now()) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'lockedUntil must be in the future',
      });
    }

    return expiry;
  }

  /**
   * No sessions restored: unlocking permits signing in, it does not sign in.
   *
   * **Clears `lockedUntil` too**. An admin unlocking a
   * temporarily-locked user must not leave a stale expiry behind for a later
   * indefinite re-lock to inherit.
   */
  async unlockUser(
    request: UserIdRequest,
    context: CallerContext,
  ): Promise<UnlockUserResponse> {
    const target = await this.load(request.id, context);

    await this.prisma.scoped(context).user.update({
      where: { id: target.id },
      data: { isLocked: false, lockedUntil: null },
    });

    this.audit.record(context, {
      action: AuditAction.USER_UNLOCKED,
      resourceType: AuditResourceType.USER,
      resourceId: target.id,
      metadata: { email: target.email },
    });

    return {};
  }

  /**
   * Clears 2FA entirely — for the user who lost their authenticator.
   *
   * Forgetting every trusted device is not optional here: leaving a
   * `trusted_devices` row alive would let the lost device keep bypassing the
   * 2FA that no longer exists, which turns a recovery action into a permanent
   * hole.
   *
   * This REMOVES a security control, so it is audited and the user is told.
   */
  async resetUserTwoFactor(
    request: UserIdRequest,
    context: CallerContext,
  ): Promise<ResetUserTwoFactorResponse> {
    const target = await this.load(request.id, context);

    const untrustedDeviceCount = await this.prisma
      .scoped(context)
      .$transaction(async (tx) => {
        await tx.user.update({
          where: { id: target.id },
          data: { twoFactorSecret: null, isTwoFactorEnabled: false },
        });
        await tx.twoFactorBackupCode.deleteMany({
          where: { userId: target.id },
        });

        // Every remembered device: two-step is off, so nothing is skipped.
        const { count } = await tx.trustedDevice.deleteMany({
          where: { userId: target.id },
        });

        return count;
      });

    this.audit.record(context, {
      action: AuditAction.USER_TWO_FACTOR_RESET,
      resourceType: AuditResourceType.USER,
      resourceId: target.id,
      // NEVER the secret or any code hash (see the conventions).
      metadata: { untrustedDeviceCount },
    });

    this.notifications.sendEmail({
      template: EmailTemplateName.SECURITY_ALERT,
      to: target.email,
      data: {
        fullName: target.fullName,
        headline: 'Two-factor authentication was reset',
        detail:
          'An administrator reset two-factor authentication on your account and removed all trusted devices. If this was not expected, contact them immediately.',
        origin: { ip: context.ip, userAgent: context.userAgent },
      },
    });

    return { untrustedDeviceCount };
  }

  /**
   * The sender of an inbound email, resolved WITHIN a known tenant.
   *
   * **Taking `organizationId` is the security design, not a convenience.**
   * Self-signup answers the same policy question and has a second branch this
   * must never grow:
   *
   * ```ts
   * const org = existingOrg ?? (await tx.organization.create({ … })); // a TENANT
   * const isFounder = existingOrg === null;                           // an ORG ADMIN
   * ```
   *
   * There is no branch here that can create an organization —
   * `inbound-sender.spec.ts` asserts that statically — so mail from an
   * unrecognized domain cannot become a new tenant owned by its sender.
   *
   * **The domain check is scoped to THIS tenant**, never the global lookup
   * self-signup uses: unscoped, a sender whose domain matches some other tenant
   * would be provisioned into that tenant while their mail was addressed here.
   *
   * **Absent `userId` means "may not author here"** — not an error. The caller
   * answers with a drop and one auto-reply.
   *
   * See `docs/decisions/0018-inbound-email-routing-and-threading.md`.
   */
  async resolveInboundSender(
    request: ResolveInboundSenderRequest,
  ): Promise<ResolveInboundSenderResponse> {
    const email = request.email ? normalizeEmail(request.email) : undefined;
    const organizationId = request.organizationId;

    if (!email || !organizationId) return { created: false };

    // Held to the plain shape here as well as at the gateway: the domain
    // decides which tenant provisions this sender. Refused as "no sender",
    // which the gateway drops as SENDER_REFUSED and answers 200, because an
    // error would make the mail provider retry the same mail.
    const domain = isPlainAddress(email) ? extractEmailDomain(email) : null;
    if (!domain) return { created: false };

    // Soft-deleted rows are excluded because the unique index is PARTIAL
    // (`WHERE deleted_at IS NULL`) — so a former member emailing in is a
    // re-provision rather than a conflict, which is the same re-hire case that
    // index was made partial for.
    const existing = await this.prisma
      .scoped(systemContext(organizationId))
      .user.findFirst({
        where: { email, deletedAt: null },
        select: { id: true },
      });

    if (existing) return { userId: existing.id, created: false };

    const organization = await this.prisma
      .scoped(systemContext(organizationId))
      .organization.findFirst({
        where: { id: organizationId, deletedAt: null },
        select: { allowedEmailDomains: true },
      });

    // Scoped: "does THIS tenant allow this domain?" — never "who claims it?".
    if (!organization?.allowedEmailDomains.includes(domain)) {
      return { created: false };
    }

    const created = await this.prisma
      .scoped(systemContext(organizationId))
      .$transaction(async (tx) => {
        // **End User, always.** The role is not a parameter and cannot be one:
        // the caller is an unauthenticated webhook, and a request-supplied role
        // is how a stranger's email becomes tenant control.
        const endUserRoleId = await this.rolesService.getEndUserRoleId(tx);

        return tx.user.create({
          data: {
            organizationId,
            email,
            // `full_name` is NOT NULL; the local part is the same stand-in the
            // Google sign-in path uses when the provider withholds a name, and
            // now through the same helper rather than a second inline `split`.
            fullName:
              request.displayName?.trim() ||
              extractEmailLocalPart(email) ||
              email,
            // No password: this account has no way to sign in until its owner
            // sets one through the ordinary reset flow. An email sender has not
            // proven they can authenticate, only that they can send mail.
            passwordHash: null,
            // Unverified — sending from an address is not proof of controlling
            // it, and the portal's own verification is what establishes that.
            isEmailVerified: false,
            // `gender` is nullable and unstated — an email sender did not answer
            // that question, and inventing a default would put a fact in the
            // record that nobody supplied.
            roles: { connect: { id: endUserRoleId } },
          },
          select: { id: true },
        });
      });

    return { userId: created.id, created: true };
  }

  // -------------------------------------------------------------------------
  // Assignment
  // -------------------------------------------------------------------------

  async setUserRoles(
    request: SetUserRolesRequest,
    context: CallerContext,
  ): Promise<UserSummaryResponse> {
    const target = await this.load(request.id, context);

    await this.prisma.scoped(context).$transaction(async (tx) => {
      // Tenant validation, the no-escalation rule and the `user_assigned`
      // counter all live in RolesService, so every grant path shares them.
      await this.rolesService.setUserRoles(
        tx,
        target.id,
        request.roleIds,
        context,
      );
    });

    // Read-back AFTER the transaction — see createUser for why: a multi-relation
    // include issues its relation loads concurrently, which inside a
    // transaction means several queries on one pinned connection.
    const user = await this.prisma.scoped(context).user.findUniqueOrThrow({
      where: { id: target.id },
      include: USER_SUMMARY_INCLUDE,
    });

    this.audit.record(context, {
      action: AuditAction.USER_ROLES_UPDATED,
      resourceType: AuditResourceType.USER,
      resourceId: target.id,
      metadata: {
        before: target.roles.map((role) => role.id),
        after: request.roleIds,
      },
    });

    return toUserSummaryResponse(
      user,
      await this.resolveAvatarUrls([user], context),
    );
  }

  async setUserDepartments(
    request: SetUserDepartmentsRequest,
    context: CallerContext,
  ): Promise<UserSummaryResponse> {
    const target = await this.load(request.id, context);
    const actorId = requireActor(context);

    await this.prisma.scoped(context).$transaction(async (tx) => {
      await tx.userDepartment.deleteMany({ where: { userId: target.id } });

      if (request.departments.length > 0) {
        await this.assignDepartments(
          tx,
          target.id,
          request.departments,
          context,
          actorId,
        );
      }
    });

    // Read-back AFTER the transaction — see createUser for why.
    const user = await this.prisma.scoped(context).user.findUniqueOrThrow({
      where: { id: target.id },
      include: USER_SUMMARY_INCLUDE,
    });

    this.audit.record(context, {
      action: AuditAction.USER_DEPARTMENTS_UPDATED,
      resourceType: AuditResourceType.USER,
      resourceId: target.id,
      // Which departments, and which is primary: a change of primary alone
      // keeps the same set and would otherwise record as no change.
      metadata: {
        before: departmentsOf(target.userDepartments),
        after: departmentsOf(user.userDepartments),
      },
    });

    return toUserSummaryResponse(
      user,
      await this.resolveAvatarUrls([user], context),
    );
  }

  // -------------------------------------------------------------------------

  /**
   * Writes department memberships, enforcing the primary invariant.
   *
   * **Exactly one primary when the list is non-empty.** Zero is as invalid as
   * two: the partial unique index only catches the "two" case, so a submission
   * with no primary would be accepted and silently leave the user with no
   * ticket routing and no document scope.
   */
  private async assignDepartments(
    client: AnyTransaction,
    userId: string,
    departments: { departmentId: string; isPrimary: boolean }[],
    context: CallerContext,
    actorId: string,
  ): Promise<void> {
    const tx = client as Prisma.TransactionClient;
    const primaryCount = departments.filter((d) => d.isPrimary).length;
    if (primaryCount !== 1) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `Exactly one department must be primary; received ${primaryCount}`,
      });
    }

    const ids = departments.map((d) => d.departmentId);
    // Every department must be in the caller's tenant. Nothing in the junction
    // table's FKs prevents linking a foreign department, because both ids are
    // individually valid.
    requireActor(context);
    const valid = await tx.department.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { id: true },
    });
    if (valid.length !== new Set(ids).size) {
      const known = new Set(valid.map((d) => d.id));
      throw new RpcException({
        code: status.NOT_FOUND,
        message: `Unknown department(s): ${ids.filter((id) => !known.has(id)).join(', ')}`,
      });
    }

    await tx.userDepartment.createMany({
      data: departments.map((department) => ({
        userId,
        departmentId: department.departmentId,
        isPrimary: department.isPrimary,
        assignedById: actorId,
      })),
    });
  }

  /**
   * Guards shared by delete and lock — both take an account out of service, so
   * both need the same three.
   */
  private async assertRemovable(
    target: UserSummaryRow,
    actorId: string,
    context: CallerContext,
  ): Promise<void> {
    if (target.id === actorId) {
      throw new RpcException({
        code: status.ABORTED,
        message: 'You cannot deactivate or lock your own account',
      });
    }

    // Only a Super Admin may take another Super Admin out of service.
    if (target.isSuperAdmin && !context.isSuperAdmin) {
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message: 'Only a platform administrator can do this to a Super Admin',
      });
    }

    // The last Org Admin. Without this the tenant becomes unadministrable and
    // there is no in-product way back — the same failure the founder-role fix
    // exists to prevent, arrived at from the other direction.
    // `String(...)` because `roles.name` is a plain VarChar while
    // SystemRoleName is a TS enum — comparing them directly is an unsafe-enum
    // comparison, and the enum's VALUE is deliberately the column's contents.
    const isOrgAdmin = target.roles.some(
      (role) => role.name === String(SystemRoleName.ORG_ADMIN),
    );
    if (!isOrgAdmin) return;

    const remaining = await this.prisma.scoped(context).user.count({
      where: {
        organizationId: target.organizationId,
        deletedAt: null,
        isLocked: false,
        id: { not: target.id },
        roles: { some: { name: SystemRoleName.ORG_ADMIN } },
      },
    });
    if (remaining === 0) {
      throw new RpcException({
        code: status.ABORTED,
        message:
          'This is the last active Org Admin. Promote another before removing this one.',
      });
    }
  }

  /**
   * Single-row read, always `findFirst` with the tenant filter.
   *
   * `findUnique({ id })` cannot express that filter, so it would return another
   * tenant's user and the handler would serialize it.
   */
  private async load(
    id: string,
    context: CallerContext,
    /**
     * Reads also find a deleted member of the tenant: their page is where
     * they're restored from. Every change still 404s for them.
     */
    { includeDeleted = false }: { includeDeleted?: boolean } = {},
  ): Promise<UserSummaryRow> {
    requireActor(context);
    const user = await this.prisma.scoped(context).user.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(includeDeleted ? { deletedAt: undefined } : {}),
      },
      include: USER_SUMMARY_INCLUDE,
    });
    if (!user) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No user with that id',
      });
    }

    return user;
  }

  // ------------------------------------------------------------------------- Avatars

  /**
   * Step 1 of presign → upload → confirm.
   *
   * `ownerId` is the CALLER, taken from the verified context inside
   * `StorageReferenceService` — there is no parameter here through which one
   * user could presign an upload into another user's avatar prefix.
   */
  async presignAvatarUpload(
    request: PresignAvatarUploadRequest,
    context: CallerContext,
  ): Promise<PresignAvatarUploadResponse> {
    requireActor(context);

    try {
      const presigned = await this.storage.presignAvatar(
        {
          contentType: request.contentType,
          sizeBytes: request.sizeBytes,
          fileName: request.originalFileName,
        },
        context,
      );

      return {
        uploadUrl: presigned.uploadUrl,
        uploadMethod: presigned.uploadMethod,
        uploadHeaders: presigned.uploadHeaders,
        objectPath: presigned.objectPath,
        expiresAt: toProtoTimestamp(presigned.expiresAt),
      };
    } catch (error) {
      throw storageClientError(error);
    }
  }

  /**
   * Step 6: confirm, then commit.
   *
   * The OLD path is read BEFORE the column is overwritten, and that ordering is
   * the whole method. Reading it afterwards would give back the new path, and
   * the supersede event would then delete the avatar the user just uploaded —
   * a one-line mistake with a very confusing symptom.
   */
  async confirmAvatarUpload(
    request: ConfirmAvatarUploadRequest,
    context: CallerContext,
  ): Promise<UserResponse> {
    const actorId = requireActor(context);

    try {
      await this.storage.confirmAvatar(request.objectPath, context);
    } catch (error) {
      throw storageClientError(error);
    }

    const existing = await this.prisma
      .unscoped('own account')
      .user.findUniqueOrThrow({
        where: { id: actorId },
        select: { avatarUrl: true },
      });

    const user = await this.prisma.unscoped('own account').user.update({
      where: { id: actorId },
      data: { avatarUrl: request.objectPath },
    });

    this.audit.record(context, {
      action: AuditAction.USER_AVATAR_UPDATED,
      resourceType: AuditResourceType.USER,
      resourceId: actorId,
      metadata: {
        before: { avatarUrl: existing.avatarUrl },
        after: { avatarUrl: request.objectPath },
      },
    });

    // ONLY if there was one. A first-ever upload has nothing to supersede, and
    // emitting for an empty path would ask storage-service to delete "whatever
    // the empty string resolves to".
    if (existing.avatarUrl) {
      this.storage.emitSuperseded(
        existing.avatarUrl,
        SupersededReason.REPLACED,
      );
    }

    return toUserResponse(user, await this.resolveAvatarUrls([user], context));
  }

  async deleteAvatar(context: CallerContext): Promise<UserResponse> {
    const actorId = requireActor(context);

    const existing = await this.prisma
      .unscoped('own account')
      .user.findUniqueOrThrow({
        where: { id: actorId },
        select: { avatarUrl: true },
      });

    const user = await this.prisma.unscoped('own account').user.update({
      where: { id: actorId },
      data: { avatarUrl: null },
    });

    this.audit.record(context, {
      action: AuditAction.USER_AVATAR_UPDATED,
      resourceType: AuditResourceType.USER,
      resourceId: actorId,
      metadata: {
        before: { avatarUrl: existing.avatarUrl },
        after: { avatarUrl: null },
      },
    });

    if (existing.avatarUrl) {
      this.storage.emitSuperseded(
        existing.avatarUrl,
        SupersededReason.RECORD_DELETED,
      );
    }

    return toUserResponse(user, await this.resolveAvatarUrls([user], context));
  }

  /**
   * Turns stored object PATHS into signed read URLs.
   *
   * Batched across a whole page rather than one call per row: a list of fifty
   * users each showing an avatar would otherwise be fifty signing calls. A path
   * that will not resolve is simply absent, and the caller renders null.
   */
  async resolveAvatarUrls(
    users: Array<{ avatarUrl: string | null }>,
    context: CallerContext,
  ): Promise<Record<string, string>> {
    return this.storage.resolveReadUrls(
      users
        .map((user) => user.avatarUrl)
        .filter((path): path is string => !!path),
      context,
    );
  }

  /**
   * The profile columns shared by `updateOwnProfile` and `updateUser`.
   *
   * An absent field means "leave unchanged"; an empty string clears. Collapsing
   * the two would make a date of birth impossible to remove once set.
   *
   * Deliberately cannot write `avatarUrl`. That column is owned by the
   * presign -> upload -> confirm flow, which is what proves the object exists
   * and belongs to the caller, and what supersedes the previous one. A profile
   * update that could set it to any string bypassed all three.
   */
  private toProfileData(request: {
    fullName?: string;
    dob?: string;
    gender?: number;
  }): Prisma.UserUpdateInput {
    // **`fullName` and `avatarUrl` are CACHED by the gateway**.
    // The entity cache behind the GraphQL user edges is invalidated
    // by the gateway MUTATIONS that reach this service, because today every
    // writer of those two columns is one: `updateOwnProfile`, `updateUser`,
    // `confirmAvatarUpload`, `deleteAvatar`.
    //
    // **A writer that is not a gateway mutation breaks that** — an SCIM sync, a
    // directory import, an admin tool calling this service directly. It would
    // leave a stale name on every ticket, message and notification for up to
    // `ENTITY_TTL_SECONDS`, with nothing failing. That is the point at which
    // the `user.*` NATS contract the cache design assumed has to exist.
    //
    // `entity-writers.spec.ts` in the gateway pins the write sites, so a fifth
    // one fails a test rather than shipping quietly.
    const data: Prisma.UserUpdateInput = {};

    if (request.fullName !== undefined) data.fullName = request.fullName.trim();
    if (request.gender !== undefined) {
      data.gender = fromProtoGender(request.gender);
    }
    if (request.dob !== undefined) {
      // `@db.Date` is a calendar date. Parsed as UTC midnight so the stored day
      // cannot shift for a server west of UTC.
      data.dob = request.dob.trim()
        ? new Date(`${request.dob}T00:00:00Z`)
        : null;
    }

    return data;
  }
}

/**
 * The lock email's body.
 *
 * **Formatted in the RECIPIENT's timezone**, not the server's or the admin's.
 * `users.timezone` is already there for quiet hours, and an unlock time in a
 * zone the reader does not live in is worse than no unlock time: it invites
 * them to try at the wrong hour and conclude the lock is permanent.
 *
 * Falls back to UTC with the zone named, rather than to a bare local-looking
 * string — an unlabeled time is the thing that generates the support ticket
 * this sentence exists to prevent.
 */
export function lockUntilSentence(
  reason: string,
  lockedUntil: Date | null,
  timezone: string | null,
): string {
  const base = `An administrator locked your account. Reason: ${reason}`;

  if (!lockedUntil) return base;

  return `${base} Your account will unlock automatically at ${formatInZone(
    lockedUntil,
    timezone ?? undefined,
  )}.`;
}

/**
 * A human-readable instant, always carrying the zone it is expressed in:
 * "Friday, October 2, 2026 at 4:12 PM GMT+7".
 */
export function formatInZone(instant: Date, zone: string = 'UTC'): string {
  try {
    return weekdayDateTimeText(instant, zone);
  } catch {
    // An invalid stored zone must not fail the LOCK — the email is the least
    // important part of that operation. Same reasoning as `safeTimezone` in
    // the rollup windows: fall back to UTC, never throw.
    return weekdayDateTimeText(instant, 'UTC');
  }
}

/** A person's departments as an audit row records them. */
function departmentsOf(
  memberships: { departmentId: string; isPrimary: boolean }[],
): { departmentIds: string[]; primaryDepartmentId: string | null } {
  return {
    departmentIds: memberships.map((membership) => membership.departmentId),
    primaryDepartmentId:
      memberships.find((membership) => membership.isPrimary)?.departmentId ??
      null,
  };
}
