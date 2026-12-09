import {
  ListPermissionsResponse,
  ListRolesRequest,
  ListRolesResponse,
  PermissionResponse,
  requireProtoTimestamp,
  RoleResponse,
  toPageRequest,
} from '@synapsedesk/grpc-proto';
import { ListRolesQueryDto } from './dto/rest/role.dto';
import {
  PermissionResponseDto,
  RoleResponseDto,
} from './dto/rest/role-response.dto';
import { PaginationResponseDto } from '../../common/dto/rest/pagination-response.dto';
import { toPaginationMetaDataResponseDto } from '../../common/mappers/pagination.mapper';

/** Wire -> REST: proto's `undefined` becomes JSON's `null`. */
export function toRoleResponseDto(role: RoleResponse): RoleResponseDto {
  return {
    id: role.id,
    name: role.name,
    description: role.description ?? null,
    isSystemRole: role.isSystemRole,
    userAssigned: role.userAssigned,
    permissionCodes: role.permissionCodes,
    createdAt: requireProtoTimestamp(role.createdAt, 'createdAt'),
    updatedAt: requireProtoTimestamp(role.updatedAt, 'updatedAt'),
  };
}

export function toPermissionResponseDto(
  permission: PermissionResponse,
): PermissionResponseDto {
  return {
    id: permission.id,
    code: permission.code,
    name: permission.name,
    group: permission.group,
    isRetired: permission.isRetired,
  };
}

/** Converts a `ListRolesResponse` into the paginated REST envelope. */
export function toRolePageDto(
  response: ListRolesResponse,
): PaginationResponseDto<RoleResponseDto> {
  return {
    items: response.items.map(toRoleResponseDto),
    meta: toPaginationMetaDataResponseDto(response.meta),
  };
}

/** Converts a `ListPermissionsResponse` off the wire into its REST DTOs. */
export function toPermissionResponseDtos(
  response: ListPermissionsResponse,
): PermissionResponseDto[] {
  return response.items.map(toPermissionResponseDto);
}

/** Builds a `ListRolesRequest` from the REST query. */
export function toListRolesRequest(query: ListRolesQueryDto): ListRolesRequest {
  return { page: toPageRequest(query), includeSystem: query.includeSystem };
}
