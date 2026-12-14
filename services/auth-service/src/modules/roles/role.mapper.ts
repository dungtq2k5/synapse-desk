import { RoleResponse, toProtoTimestamp } from '@synapsedesk/grpc-proto';
import type { Prisma } from '../../generated/prisma/client';

/** The joins every RoleResponse needs. */
export const ROLE_INCLUDE = {
  permissions: { select: { code: true } },
} satisfies Prisma.RoleInclude;

export type RoleRow = Prisma.RoleGetPayload<{ include: typeof ROLE_INCLUDE }>;

/**
 * {@link ROLE_INCLUDE} for a tenant's read, with its own holders counted.
 *
 * A system role is one row every tenant shares, so its stored `userAssigned`
 * counts every tenant's holders; a tenant is shown only its own.
 */
export function tenantRoleInclude(organizationId: string) {
  return {
    ...ROLE_INCLUDE,
    _count: { select: { users: { where: { organizationId } } } },
  } satisfies Prisma.RoleInclude;
}

/**
 * An ALLOW-LIST, like every other mapper here. Spreading the row would ship
 * `organizationId` and `createdById`, and every column added from now on.
 */
export function toRoleResponse(
  role: RoleRow & { _count?: { users: number } },
): RoleResponse {
  const isSystemRole = role.organizationId === null && role.isSystemRole;
  return {
    id: role.id,
    name: role.name,
    description: role.description ?? undefined,
    // Derived from the two columns together, not from `isSystemRole` alone: a
    // tenant row could in principle carry the flag, and only the NULL
    // organization makes it global.
    isSystemRole,
    // A tenant read counts its own holders of a shared system role; the
    // platform's read, with no count, shows them all.
    userAssigned:
      isSystemRole && role._count ? role._count.users : role.userAssigned,
    permissionCodes: role.permissions.map((permission) => permission.code),
    createdAt: toProtoTimestamp(role.createdAt),
    updatedAt: toProtoTimestamp(role.updatedAt),
  };
}
