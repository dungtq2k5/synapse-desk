/**
 * @file A user as the REST API returns it.
 *
 * **REST only — it shares nothing with the GraphQL surface.** The schema's
 * `type User` is `UserResponseGqlDto`, declared separately in `./graphql/`. The
 * two describe the same domain object and are deliberately not the same class:
 * a DTO is a transport contract, and the two transports version independently.
 * `dto-contract.e2e-spec.ts` asserts the field sets agree.
 *
 * No validators: nothing validates a response. The Swagger plugin publishes
 * each field's type, nullability, enum and description from the TypeScript
 * and the JSDoc; `@ApiProperty` adds only what a type can't say (a `format`,
 * the permission codes).
 */

import { ApiProperty } from '@nestjs/swagger';
import {
  Gender,
  OrgStatus,
  PERMISSION_CODES,
  type PermissionCode,
} from '@synapsedesk/contracts';

/** A user as every REST route returns them. */
export class UserResponseDto {
  @ApiProperty({ format: 'uuid' })
  readonly id!: string;

  /**
   * null for platform Super Admins, who belong to no tenant (RDM). Typed
   * non-nullable, this field made the seeded super admin impossible to return
   * from the API at all.
   */
  @ApiProperty({ format: 'uuid' })
  readonly organizationId!: string | null;

  readonly fullName!: string;

  @ApiProperty({ format: 'uri' })
  readonly avatarUrl!: string | null;

  @ApiProperty({ format: 'email' })
  readonly email!: string;

  readonly isEmailVerified!: boolean;

  readonly phoneNumber!: string | null;

  readonly isPhoneVerified!: boolean;

  /**
   * Date of birth as ISO `YYYY-MM-DD` — a calendar date, with no time and no
   * zone. `null` when the user has not given one.
   */
  readonly dob!: string | null;

  readonly gender!: Gender;

  readonly lastLoginAt!: Date | null;

  readonly isLocked!: boolean;

  /**
   * When a temporary lock lapses. `null` means the lock is INDEFINITE.
   *
   * Render on `isLocked`; read this to show *when* the lock ends.
   */
  readonly lockedUntil!: Date | null;

  readonly isTwoFactorEnabled!: boolean;

  readonly createdAt!: Date;

  readonly updatedAt!: Date;
}

/** The authenticated caller, with their permissions and departments. */
export class CurrentUserResponseDto {
  readonly user!: UserResponseDto;

  /** Every permission code the caller holds, granted through their roles. */
  @ApiProperty({ enum: PERMISSION_CODES, isArray: true })
  readonly permissionCodes!: PermissionCode[];

  @ApiProperty({ type: [String], format: 'uuid' })
  readonly departmentIds!: string[];

  /**
   * Whether the account has a password. A Google-only one doesn't, and sets
   * one through `POST /auth/password/forgot`.
   */
  readonly hasPassword!: boolean;

  /**
   * The caller's organization's status, answered in every status: the
   * past-due banner and the frozen page read it. Null for a Super Admin, who
   * has no organization.
   */
  readonly organizationStatus!: OrgStatus | null;

  /**
   * The caller's organization's name, answered in every status: the frozen
   * page names it. Null for a Super Admin.
   */
  readonly organizationName!: string | null;

  /** A platform Super Admin, who has no organization and uses the console. */
  readonly isSuperAdmin!: boolean;
}
