/** What the user-administration routes return. */

import { UserResponseDto } from './user-response.dto';
import { PERMISSION_CODES, type PermissionCode } from '@synapsedesk/contracts';
import { ApiProperty } from '@nestjs/swagger';

export class UserSummaryResponseDto {
  readonly user!: UserResponseDto;
  readonly roleIds!: string[];
  readonly roleNames!: string[];
  readonly departmentIds!: string[];
  /** Non-null only on a deactivated account. */
  readonly deletedAt!: Date | null;
  readonly deletedByName!: string | null;
}

export class RevokedSessionCountResponseDto {
  readonly revokedSessionCount!: number;
}

export class UntrustedDeviceCountResponseDto {
  readonly untrustedDeviceCount!: number;
}

export class UserPermissionsResponseDto {
  @ApiProperty({ enum: PERMISSION_CODES, isArray: true })
  readonly permissionCodes!: PermissionCode[];
}
