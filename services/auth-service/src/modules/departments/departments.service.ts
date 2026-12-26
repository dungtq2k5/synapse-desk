import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  ListDepartmentsByIdsRequest,
  ListDepartmentsByIdsResponse,
  AddDepartmentMembersRequest,
  AddDepartmentMembersResponse,
  CallerContext,
  CreateDepartmentRequest,
  DeleteDepartmentResponse,
  DepartmentIdRequest,
  DepartmentResponse,
  GetDepartmentRequest,
  ListDepartmentMembersRequest,
  ListDepartmentMembersResponse,
  ListDepartmentsRequest,
  ListDepartmentsResponse,
  RemoveDepartmentMemberRequest,
  RemoveDepartmentMemberResponse,
  toPageMeta,
  UpdateDepartmentRequest,
  emptyPage,
  toPrismaPage,
  toSearchFilter,
} from '@synapsedesk/grpc-proto';
import {
  AuditAction,
  AuditResourceType,
  BATCH_ID_LIMIT,
  DEPARTMENT_MEMBER_SORTABLE_FIELDS,
  DEPARTMENT_SORTABLE_FIELDS,
  normalizeBatchIds,
  RefusalCode,
} from '@synapsedesk/contracts';
import {
  isUniqueConstraintViolation,
  withRefusalCode,
} from '@synapsedesk/core';
import {
  AuditPublisher,
  requireActor,
  requireActorOrSystem,
  requireTenant,
  restoreData,
  restoreOrConflict,
  softDeleteData,
} from '@synapsedesk/nest-common';
import { PrismaService } from '../prisma/prisma.service';
import { StorageReferenceService } from '../storage-client/storage-reference.service';
import {
  DepartmentRow,
  toDepartmentMemberResponse,
  toDepartmentResponse,
} from './department.mapper';
import { Prisma } from '../../generated/prisma/client';

/** The joins every DepartmentResponse needs. */
const DEPARTMENT_INCLUDE = {
  // Active members only, as the member list counts them: a deleted user keeps
  // their membership so a restore returns them to the department, and counting
  // it would block deleting a department nobody active belongs to.
  _count: {
    select: { userDepartments: { where: { user: { deletedAt: null } } } },
  },
  deletedBy: { select: { fullName: true } },
} satisfies Prisma.DepartmentInclude;

@Injectable()
export class DepartmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditPublisher,
    // Member listings embed a user, whose avatar is a storage object path.
    private readonly storage: StorageReferenceService,
  ) {}

  async listDepartments(
    request: ListDepartmentsRequest,
    context: CallerContext,
  ): Promise<ListDepartmentsResponse> {
    const page = request.page ?? emptyPage();
    const { skip, take, orderBy } = toPrismaPage(
      page,
      DEPARTMENT_SORTABLE_FIELDS,
    );

    // A job too: ticket-service routes a lost question by the oldest one.
    requireActorOrSystem(context);
    const where: Prisma.DepartmentWhereInput = {
      deletedAt: null,
      // An admin asking for the recycle bin overrides `deletedAt: null`.
      // Spread AFTER it, or the default wins and the flag silently does
      // nothing.
      ...(request.includeDeleted ? { deletedAt: undefined } : {}),
      ...(toSearchFilter(page.searchTerm)
        ? { name: toSearchFilter(page.searchTerm) }
        : {}),
    };

    const [items, totalItems] = await Promise.all([
      this.prisma.scoped(context).department.findMany({
        where,
        include: DEPARTMENT_INCLUDE,
        orderBy,
        skip,
        take,
      }),
      this.prisma.scoped(context).department.count({ where }),
    ]);

    return {
      items: items.map(toDepartmentResponse),
      meta: toPageMeta(page, totalItems, items.length),
    };
  }

  /**
   * The batch read behind the departments DataLoader
   *
   * `Ticket.department`, `Document.departments` and `User.departments` all
   * traverse to this, which is why it is the second-most-used batch RPC in the
   * system.
   *
   * All six contract properties, and the first is the one that matters most:
   * **tenant scope comes from the CALLER CONTEXT, never from a request field.**
   * The id is a loader's cache key and carries no tenant, so this method is the
   * only thing standing between a uuid and another tenant's department.
   *
   * **Soft-deleted departments are returned.** Reads pin
   * `deletedAt: null` by default and that is wrong here: a ticket still
   * referencing a retired department has to render its name, and omitting it
   * would make the edge null — indistinguishable from a department that never
   * existed, and shown to the user as a blank.
   */
  async listDepartmentsByIds(
    request: ListDepartmentsByIdsRequest,
    context: CallerContext,
  ): Promise<ListDepartmentsByIdsResponse> {
    const { ids, overLimit } = normalizeBatchIds(request.departmentIds);

    if (overLimit) {
      // An ERROR rather than a truncation. A truncated
      // batch is indistinguishable from those rows having been deleted, so the
      // page renders with silent gaps and nothing reports a problem.
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `At most ${BATCH_ID_LIMIT} department ids per call`,
      });
    }

    if (ids.length === 0) return { items: [] };

    requireActor(context);
    const items = await this.prisma.scoped(context).department.findMany({
      where: {
        // Deleted ones too: a retired department must not disappear from
        // every ticket citing it.
        deletedAt: undefined,
        id: { in: ids },
      },
      include: DEPARTMENT_INCLUDE,
    });

    // Returned as a SET, in whatever order the database chose — property 6. The
    // caller maps it back onto its keys; making this order-preserving would be
    // a promise every implementation must keep and no test naturally checks.
    return { items: items.map(toDepartmentResponse) };
  }

  async getDepartment(
    request: GetDepartmentRequest,
    context: CallerContext,
  ): Promise<DepartmentResponse> {
    return toDepartmentResponse(await this.load(request.id, context));
  }

  async createDepartment(
    request: CreateDepartmentRequest,
    context: CallerContext,
  ): Promise<DepartmentResponse> {
    const organizationId = requireTenant(context);
    const name = request.name.trim();

    // The include is NOT on the write. A write that also loads relations makes
    // Prisma open an implicit transaction and run those loads concurrently on
    // its single connection — deprecated in pg today, removed in pg@9.
    const department = await this.createOrConflict(() =>
      this.prisma.scoped(context).department.create({
        data: {
          organizationId,
          name,
          description: request.description?.trim() || null,
        },
        select: { id: true, name: true },
      }),
    );

    this.audit.record(context, {
      action: AuditAction.DEPARTMENT_CREATED,
      resourceType: AuditResourceType.DEPARTMENT,
      resourceId: department.id,
      metadata: { name: department.name },
    });

    return toDepartmentResponse(
      await this.loadWithCounts(department.id, context),
    );
  }

  async updateDepartment(
    request: UpdateDepartmentRequest,
    context: CallerContext,
  ): Promise<DepartmentResponse> {
    const existing = await this.load(request.id, context);

    // An absent field means "leave unchanged"; an empty description means
    // "clear it". Collapsing the two would make it impossible to remove a
    // description once set.
    const data: Prisma.DepartmentUpdateInput = {};
    if (request.name !== undefined) data.name = request.name.trim();
    if (request.description !== undefined) {
      data.description = request.description.trim() || null;
    }

    const department = await this.createOrConflict(() =>
      this.prisma.scoped(context).department.update({
        where: { id: existing.id },
        data,
        select: { id: true, name: true, description: true },
      }),
    );

    this.audit.record(context, {
      action: AuditAction.DEPARTMENT_UPDATED,
      resourceType: AuditResourceType.DEPARTMENT,
      resourceId: department.id,
      // Before/after, so "who renamed Support to Tier 1?" is answerable. Both
      // columns are non-sensitive; nothing here needs redacting.
      metadata: {
        before: { name: existing.name, description: existing.description },
        after: { name: department.name, description: department.description },
      },
    });

    return toDepartmentResponse(
      await this.loadWithCounts(department.id, context),
    );
  }

  /**
   * Soft delete, BLOCKED while the department still has members.
   *
   * Deleting one with members silently strips their `is_primary` and their
   * document scoping — a permission and routing change nobody authorized. The
   * caller is told how many are in the way so they can reassign first.
   *
   * (The plan's real rule is "blocked while it holds open tickets". That is
   * Domain B and does not exist yet; membership is the same class of guard and
   * is checkable today.)
   */
  async deleteDepartment(
    request: DepartmentIdRequest,
    context: CallerContext,
  ): Promise<DeleteDepartmentResponse> {
    const department = await this.load(request.id, context);

    const memberCount = department._count.userDepartments;
    if (memberCount > 0) {
      throw new RpcException({
        // ABORTED, not FAILED_PRECONDITION: both are "the state is wrong", but
        // the gateway maps FAILED_PRECONDITION to 400 and ABORTED to 409 per
        // the canonical gRPC/HTTP table. This is a conflict with the CURRENT
        // state of the resource -- retryable once the members move -- which is
        // what 409 means and what api-endpoints-plan specifies.
        code: status.ABORTED,
        message: withRefusalCode(
          `This department still has ${memberCount} member(s). Reassign them before deleting it.`,
          { code: RefusalCode.DEPARTMENT_HAS_MEMBERS, memberCount },
        ),
      });
    }

    await this.prisma.scoped(context).department.update({
      where: { id: department.id },
      data: softDeleteData(requireActor(context)),
    });

    this.audit.record(context, {
      action: AuditAction.DEPARTMENT_DELETED,
      resourceType: AuditResourceType.DEPARTMENT,
      resourceId: department.id,
      metadata: { name: department.name },
    });

    return {};
  }

  async restoreDepartment(
    request: DepartmentIdRequest,
    context: CallerContext,
  ): Promise<DepartmentResponse> {
    // Deliberately NOT `this.load`, which excludes soft-deleted rows — the only
    // rows this method can act on.
    requireActor(context);
    const existing = await this.prisma.scoped(context).department.findFirst({
      where: {
        id: request.id,
        deletedAt: { not: null },
      },
      select: { id: true, name: true },
    });
    if (!existing) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No deleted department with that id',
      });
    }

    // Clearing `deleted_at` re-enters `departments_org_name_key`, which is
    // partial on `WHERE deleted_at IS NULL`. If someone reused the name while
    // this row was deleted, that is a 409 rather than a 500.
    const department = await restoreOrConflict(
      () =>
        this.prisma.scoped(context).department.update({
          where: { id: existing.id },
          data: restoreData(),
          select: { id: true, name: true },
        }),
      `Another department is already named '${existing.name}'. Rename it before restoring this one.`,
    );

    this.audit.record(context, {
      action: AuditAction.DEPARTMENT_RESTORED,
      resourceType: AuditResourceType.DEPARTMENT,
      resourceId: department.id,
      metadata: { name: department.name },
    });

    return toDepartmentResponse(
      await this.loadWithCounts(department.id, context),
    );
  }

  // ----------------------------------------------------------------------- Membership

  async listDepartmentMembers(
    request: ListDepartmentMembersRequest,
    context: CallerContext,
  ): Promise<ListDepartmentMembersResponse> {
    // Resolves the department under the tenant filter first, so a department id
    // from another tenant 404s here rather than returning its member list.
    const department = await this.load(request.departmentId, context);

    const page = request.page ?? emptyPage();
    const { skip, take, orderBy } = toPrismaPage(
      page,
      DEPARTMENT_MEMBER_SORTABLE_FIELDS,
    );

    const search = toSearchFilter(page.searchTerm);
    const where: Prisma.UserDepartmentWhereInput = {
      departmentId: department.id,
      user: {
        deletedAt: null,
        ...(search ? { OR: [{ fullName: search }, { email: search }] } : {}),
      },
    };

    const [items, totalItems] = await Promise.all([
      this.prisma.scoped(context).userDepartment.findMany({
        where,
        include: {
          user: true,
          assignedBy: { select: { fullName: true } },
        },
        orderBy,
        skip,
        take,
      }),
      this.prisma.scoped(context).userDepartment.count({ where }),
    ]);

    // Member rows embed a user, so they leak a raw object path exactly as the
    // user endpoints did. One batched call for the page; the arrow is required
    // so `map` cannot pass the INDEX as the url map.
    const avatarUrls = await this.storage.resolveReadUrls(
      items
        .map((item) => item.user.avatarUrl)
        .filter((path): path is string => !!path),
      context,
    );

    return {
      items: items.map((item) => toDepartmentMemberResponse(item, avatarUrls)),
      meta: toPageMeta(page, totalItems, items.length),
    };
  }

  /**
   * Bulk add. Idempotent: re-adding an existing member updates the row rather
   * than failing on the composite primary key, so a retried request is safe.
   */
  async addDepartmentMembers(
    request: AddDepartmentMembersRequest,
    context: CallerContext,
  ): Promise<AddDepartmentMembersResponse> {
    const department = await this.load(request.departmentId, context);
    const actorId = requireActor(context);

    const userIds = [...new Set(request.userIds)];
    if (userIds.length === 0) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'No users given',
      });
    }

    const result = await this.prisma
      .scoped(context)
      .$transaction(async (tx) => {
        // EVERY user must be in the caller's tenant, and this is the only thing
        // that checks it: nothing in `user_departments` FKs prevents linking a
        // foreign user to your department, because both ids are individually
        // valid. Without this an admin could add another tenant's users and read
        // them back through the member list.
        const found = await tx.user.findMany({
          where: { id: { in: userIds }, deletedAt: null },
          select: { id: true },
        });

        if (found.length !== userIds.length) {
          const known = new Set(found.map((user) => user.id));
          throw new RpcException({
            code: status.NOT_FOUND,
            // NOT_FOUND rather than PERMISSION_DENIED: "that user exists but is
            // not yours" confirms the id, turning this into a cross-tenant
            // existence oracle.
            message: `Unknown user(s): ${userIds.filter((id) => !known.has(id)).join(', ')}`,
          });
        }

        const existing = await tx.userDepartment.findMany({
          where: { departmentId: department.id, userId: { in: userIds } },
          select: { userId: true },
        });
        const existingIds = new Set(existing.map((row) => row.userId));

        // Demote FIRST, before anything is written to this department.
        //
        // Only one membership per user may be primary, and
        // `user_departments_primary_key` enforces it immediately — the index is
        // not DEFERRABLE, so it is checked per statement rather than at commit.
        // Promoting someone whose primary is currently elsewhere therefore has to
        // clear the old row before the new one exists, or the insert violates the
        // index and the whole batch dies.
        //
        // This ran AFTER the writes below until a test caught it: adding a user
        // to a new department as their primary failed outright whenever they
        // already had a primary somewhere else — which is the single most common
        // way the operation is used.
        if (request.isPrimary) {
          await tx.userDepartment.updateMany({
            where: {
              userId: { in: userIds },
              departmentId: { not: department.id },
              isPrimary: true,
            },
            data: { isPrimary: false },
          });
        }

        // `updateMany` + `createMany` rather than N upserts: two statements
        // regardless of batch size.
        if (existingIds.size > 0) {
          await tx.userDepartment.updateMany({
            where: {
              departmentId: department.id,
              userId: { in: [...existingIds] },
            },
            data: { isPrimary: request.isPrimary, assignedById: actorId },
          });
        }

        const toCreate = userIds.filter((id) => !existingIds.has(id));
        if (toCreate.length > 0) {
          await tx.userDepartment.createMany({
            data: toCreate.map((userId) => ({
              userId,
              departmentId: department.id,
              isPrimary: request.isPrimary,
              assignedById: actorId,
            })),
          });
        }

        return { addedCount: toCreate.length, updatedCount: existingIds.size };
      });

    this.audit.record(context, {
      action: AuditAction.DEPARTMENT_MEMBERS_ADDED,
      resourceType: AuditResourceType.DEPARTMENT,
      resourceId: department.id,
      metadata: { userIds, isPrimary: request.isPrimary, ...result },
    });

    return result;
  }

  /**
   * Removes one membership.
   *
   * **409 when it is the user's primary and they have others**, rather than
   * promoting one automatically. Silently reassigning someone's primary
   * department changes their ticket routing and their RAG document scope
   * without anyone deciding to — the caller must choose the replacement.
   *
   * Removing the ONLY membership is allowed: the user ends up in no department,
   * which nothing forbids, and blocking it would make an employee impossible to
   * take off a team.
   */
  async removeDepartmentMember(
    request: RemoveDepartmentMemberRequest,
    context: CallerContext,
  ): Promise<RemoveDepartmentMemberResponse> {
    const department = await this.load(request.departmentId, context);

    const membership = await this.prisma
      .scoped(context)
      .userDepartment.findUnique({
        // Safe as a findUnique: `department` was
        // already resolved under the tenant filter above, so this composite key is
        // pinned to a department the caller may see.
        where: {
          userId_departmentId: {
            userId: request.userId,
            departmentId: department.id,
          },
        },
        select: { isPrimary: true },
      });
    if (!membership) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'That user is not a member of this department',
      });
    }

    if (membership.isPrimary) {
      const otherCount = await this.prisma
        .scoped(context)
        .userDepartment.count({
          where: {
            userId: request.userId,
            departmentId: { not: department.id },
            department: { deletedAt: null },
          },
        });
      if (otherCount > 0) {
        throw new RpcException({
          // ABORTED -> 409, same reasoning as deleteDepartment above.
          code: status.ABORTED,
          message: withRefusalCode(
            "This is the user's primary department. Set another of their departments as primary first.",
            { code: RefusalCode.PRIMARY_DEPARTMENT },
          ),
        });
      }
    }

    await this.prisma.scoped(context).userDepartment.delete({
      where: {
        userId_departmentId: {
          userId: request.userId,
          departmentId: department.id,
        },
      },
    });

    this.audit.record(context, {
      action: AuditAction.DEPARTMENT_MEMBER_REMOVED,
      resourceType: AuditResourceType.DEPARTMENT,
      resourceId: department.id,
      metadata: { userId: request.userId, wasPrimary: membership.isPrimary },
    });

    return {};
  }

  // -------------------------------------------------------------------------

  /**
   * Single-row read, always `findFirst` with the tenant filter.
   *
   * `findUnique({ where: { id } })` is the tempting version and is a
   * cross-tenant read: its `where` accepts only unique fields, so the tenant
   * filter is inexpressible and another tenant's row comes back and gets
   * serialized. NOT_FOUND on a miss, never PERMISSION_DENIED — the latter
   * confirms the row exists.
   */
  private async load(
    id: string,
    context: CallerContext,
  ): Promise<DepartmentRow> {
    requireActor(context);
    const department = await this.prisma.scoped(context).department.findFirst({
      where: { id, deletedAt: null },
      include: DEPARTMENT_INCLUDE,
    });
    if (!department) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No department with that id',
      });
    }

    return department;
  }

  /**
   * Re-reads a row the caller just wrote, with its counts.
   *
   * Exists so the writes above can stay plain statements: attaching
   * DEPARTMENT_INCLUDE to a create/update makes Prisma wrap the write in an
   * implicit transaction and issue the relation loads concurrently on that
   * transaction's single connection. No tenant filter — the caller has already
   * proved the row is theirs by writing to it.
   */
  private loadWithCounts(
    id: string,
    context: CallerContext,
  ): Promise<DepartmentRow> {
    return this.prisma.scoped(context).department.findUniqueOrThrow({
      where: { id },
      include: DEPARTMENT_INCLUDE,
    });
  }

  /**
   * Turns the name-uniqueness violation into a conflict.
   *
   * The index is partial (`WHERE deleted_at IS NULL`), so a pre-check would
   * still race two concurrent creates of the same name — the constraint is the
   * only thing that makes the duplicate impossible, and this reports it as what
   * it is.
   */
  private async createOrConflict<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (isUniqueConstraintViolation(error)) {
        throw new RpcException({
          code: status.ALREADY_EXISTS,
          message: 'A department with that name already exists',
        });
      }
      throw error;
    }
  }
}
