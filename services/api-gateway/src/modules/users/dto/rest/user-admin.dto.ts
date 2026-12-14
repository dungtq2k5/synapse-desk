import { NoEmoji } from '../../../../common/decorators/no-emoji.decorator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  DEFAULT_SEARCH,
  USER_SORTABLE_FIELDS,
  type UserSortableField,
} from '@synapsedesk/contracts';
import {
  MAX_FULL_NAME_LENGTH,
  MAX_LOCK_REASON_LENGTH,
  MIN_FULL_NAME_LENGTH,
} from '../../../../common/config/dto.config';
import { SearchPaginationDto } from '../../../../common/dto/rest/search-pagination.dto';
import { ToBoolean } from '../../../../common/decorators/to-boolean.decorator';
import { IsFutureDate } from '../../../../common/decorators/is-future-date.decorator';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';
import {
  PublishedDateTime,
  PublishedEmail,
} from '../../../../common/decorators/published-validators.decorator';

export class ListUsersQueryDto extends OmitType(SearchPaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(USER_SORTABLE_FIELDS)
  // `@ApiPropertyOptional()` is required here: the Swagger plugin derives
  // `required` from TYPESCRIPT optionality, so a defaulted non-optional field
  // is documented as mandatory and a generated client refuses to omit it.
  @ApiPropertyOptional()
  readonly sortBy: UserSortableField = DEFAULT_SEARCH.SORT_BY;

  @OptionalNonNull()
  @IsUUID()
  readonly departmentId?: string;

  @OptionalNonNull()
  @IsUUID()
  readonly roleId?: string;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  readonly isLocked?: boolean;

  /** Requires `user.delete`, checked in the controller. */
  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly includeDeleted: boolean = false;
}

/**
 * Direct creation, for seeding and service accounts.
 *
 * There is no password field, and that is the point: an admin-chosen password
 * has to reach the human out of band, and `isEmailVerified` would start false
 * and unproven either way. The account is created without one and the user sets
 * it through the reset flow. The normal path is `POST /users/invitations`.
 */
export class CreateUserDto {
  @PublishedEmail()
  readonly email!: string;

  @IsString()
  @MinLength(MIN_FULL_NAME_LENGTH)
  @MaxLength(MAX_FULL_NAME_LENGTH)
  @NoEmoji()
  readonly fullName!: string;

  @OptionalNonNull()
  @IsArray()
  @IsUUID('all', { each: true })
  @ApiPropertyOptional()
  readonly roleIds: string[] = [];

  @OptionalNonNull()
  @IsArray()
  @IsUUID('all', { each: true })
  @ApiPropertyOptional()
  readonly departmentIds: string[] = [];

  @OptionalNonNull()
  @IsUUID()
  readonly primaryDepartmentId?: string;
}

export class LockUserDto {
  /**
   * Why the account is being locked. Required — it lands in the audit metadata
   * and in the email to the user.
   */
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_LOCK_REASON_LENGTH)
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly reason!: string;

  /**
   * When the lock should lapse.
   *
   * **Absent means INDEFINITE**, which is the existing product and the default
   * an admin gets by not thinking about it.
   *
   * **A PAST date is rejected**, not accepted. The database would take
   * it happily and the account would lock and unlock in the same instant —
   * legal, and incomprehensible to the admin who set it and the user who got
   * the email. Validated here and re-checked in auth-service, because the
   * gateway is not the only possible caller.
   *
   * A date-time with an offset: it becomes an instant on its way to
   * auth-service, and a date alone or a time with no offset doesn't say which
   * instant.
   *
   * Must be a date in the future.
   */
  @OptionalNonNull()
  @PublishedDateTime()
  @IsFutureDate()
  readonly lockedUntil?: string;
}

export class SetUserRolesDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  // Required, and NOT defaulted to `[]`: this route SETS the role list, so an
  // omitted body would read as "strip every role" rather than "change nothing".
  readonly roleIds!: string[];
}

export class DepartmentAssignmentDto {
  @IsUUID()
  readonly departmentId!: string;

  @IsBoolean()
  readonly isPrimary!: boolean;
}

export class SetUserDepartmentsDto {
  /**
   * The departments to assign, and which of them is primary.
   *
   * Exactly one entry must be primary when the list is non-empty; the service
   * enforces it, because zero is as invalid as two.
   */
  @IsArray()
  // Required for the same reason as `SetUserRolesDto.roleIds`: this route SETS
  // the list, so a default would turn an omitted body into a mass unassignment.
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => DepartmentAssignmentDto)
  readonly departments!: DepartmentAssignmentDto[];
}
