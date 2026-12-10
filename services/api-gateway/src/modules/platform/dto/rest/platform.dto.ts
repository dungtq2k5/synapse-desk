import { NoEmoji } from '../../../../common/decorators/no-emoji.decorator';
import { ISO_DATE_PATTERN } from '../../../../common/config/dto.config';
import { MARKDOWN_FIELD_CONTRACT } from '../../../../common/config/markdown-contract.config';
import {
  MAX_ADMIN_REASON_LENGTH,
  MAX_ALLOWED_EMAIL_DOMAINS,
  MAX_FULL_NAME_LENGTH,
  MAX_ORGANIZATION_DOMAIN_LENGTH,
  MAX_ORGANIZATION_NAME_LENGTH,
  MAX_ORGANIZATION_SLUG_LENGTH,
  ORGANIZATION_SLUG_PATTERN,
  MAX_ROLE_DESCRIPTION_LENGTH,
  MAX_ROLE_NAME_LENGTH,
  MIN_AGENT_SEATS,
  MIN_AI_TOKEN_BUDGET,
  MIN_FULL_NAME_LENGTH,
  MIN_ORGANIZATION_NAME_LENGTH,
  MIN_ORGANIZATION_SLUG_LENGTH,
  MIN_STORAGE_BYTES,
  MAX_PLAN_NAME_LENGTH,
  MAX_PLAN_PRICES,
  MAX_STRIPE_ID_LENGTH,
  MIN_PLAN_NAME_LENGTH,
  PLAN_BILLING_INTERVALS,
  STRIPE_ID_PATTERN,
  type PlanBillingInterval,
} from '../../../../common/config/dto.config';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import {
  AI_MODEL_TIERS,
  DEFAULT_SEARCH,
  type AiModelTier,
  MAX_ANALYTICS_RANGE_DAYS,
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS_PER_TENANT,
  ORGANIZATION_SORTABLE_FIELDS,
  PLAN_SORTABLE_FIELDS,
  OrgStatus,
  PERMISSION_CODES,
  PermissionCode,
  USER_SORTABLE_FIELDS,
  type OrganizationSortableField,
  type PlanSortableField,
  type UserSortableField,
  ROLE_SORTABLE_FIELDS,
  type RoleSortableField,
} from '@synapsedesk/contracts';
import { lowerIfString, trimIfString } from '@synapsedesk/core';
import { SearchPaginationDto } from '../../../../common/dto/rest/search-pagination.dto';
import { ToBoolean } from '../../../../common/decorators/to-boolean.decorator';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';
import {
  PublishedEmail,
  PublishedMatches,
} from '../../../../common/decorators/published-validators.decorator';
import { PaginationDto } from '../../../../common/dto/rest/pagination.dto';

export class ListPlatformOrganizationsQueryDto extends OmitType(
  SearchPaginationDto,
  ['sortBy'] as const,
) {
  @OptionalNonNull()
  @IsString()
  @IsIn(ORGANIZATION_SORTABLE_FIELDS)
  // `@ApiPropertyOptional()` is required here: the Swagger plugin derives
  // `required` from TYPESCRIPT optionality, so a defaulted non-optional field
  // is documented as mandatory and a generated client refuses to omit it.
  @ApiPropertyOptional()
  readonly sortBy: OrganizationSortableField = DEFAULT_SEARCH.SORT_BY;

  @OptionalNonNull()
  @IsIn(Object.values(OrgStatus))
  readonly status?: OrgStatus;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly includeDeleted: boolean = false;
}

/**
 * Query parameters for `GET /platform/roles`: pagination and the roles
 * allowlist auth-service sorts global roles by, the same one `GET /roles` uses.
 */
export class ListGlobalRolesQueryDto extends OmitType(PaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(ROLE_SORTABLE_FIELDS)
  @ApiPropertyOptional()
  readonly sortBy: RoleSortableField = DEFAULT_SEARCH.SORT_BY;
}

export class ListPlatformUsersQueryDto extends OmitType(SearchPaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(USER_SORTABLE_FIELDS)
  @ApiPropertyOptional()
  readonly sortBy: UserSortableField = DEFAULT_SEARCH.SORT_BY;

  @OptionalNonNull()
  @IsUUID()
  readonly organizationId?: string;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly includeDeleted: boolean = false;
}

/**
 * Creates a tenant AND its first Org Admin. Both or neither.
 *
 * No admin password field, deliberately: an admin-chosen password has to reach
 * the human out of band, and the reset flow is what proves they hold the
 * address anyway.
 */
export class CreatePlatformOrganizationDto {
  @IsString()
  @MinLength(MIN_ORGANIZATION_NAME_LENGTH)
  @MaxLength(MAX_ORGANIZATION_NAME_LENGTH)
  @Transform(trimIfString)
  @NoEmoji()
  readonly name!: string;

  @IsString()
  @MinLength(MIN_ORGANIZATION_SLUG_LENGTH)
  @MaxLength(MAX_ORGANIZATION_SLUG_LENGTH)
  @PublishedMatches(ORGANIZATION_SLUG_PATTERN)
  // **Lowercased BEFORE the pattern, and that is a compatibility fix.**
  // class-transformer runs ahead of class-validator regardless of decorator
  // order, so `ACME-CORP` becomes `acme-corp` and passes. Without it the
  // pattern turned a request that used to succeed into a 400: the service has
  // done `.trim().toLowerCase()` on this field all along
  // (`platform.service.ts`), so uppercase was accepted and canonicalized, not
  // rejected. Moving the refusal earlier is right for `acme corp` and
  // `acme/corp`, which nothing ever fixed — it is not right for case.
  @Transform(lowerIfString)
  @Transform(trimIfString)
  readonly slug!: string;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_ORGANIZATION_DOMAIN_LENGTH)
  @Transform(trimIfString)
  readonly domain?: string;

  @OptionalNonNull()
  @IsArray()
  @ArrayMaxSize(MAX_ALLOWED_EMAIL_DOMAINS)
  @IsString({ each: true })
  @ApiPropertyOptional()
  readonly allowedEmailDomains: string[] = [];

  @PublishedEmail()
  readonly adminEmail!: string;

  @IsString()
  @MinLength(MIN_FULL_NAME_LENGTH)
  @MaxLength(MAX_FULL_NAME_LENGTH)
  @Transform(trimIfString)
  readonly adminFullName!: string;

  @OptionalNonNull()
  @IsInt()
  @Min(MIN_AGENT_SEATS)
  // The `?` is load-bearing: this maps to an `optional` proto field, where
  // ABSENT and zero are different messages. The proto says it outright --
  // "absent takes the schema default rather than zero" -- so a default here
  // would create a tenant with no storage, or reset a quota on every PATCH.
  readonly maxAgentSeats?: number;

  @OptionalNonNull()
  @IsInt()
  @Min(MIN_STORAGE_BYTES)
  // The `?` is load-bearing: this maps to an `optional` proto field, where
  // ABSENT and zero are different messages. The proto says it outright --
  // "absent takes the schema default rather than zero" -- so a default here
  // would create a tenant with no storage, or reset a quota on every PATCH.
  readonly maxStorageBytes?: number;

  /**
   * The AI allowance a month, in millionths of a US dollar (1000000 is
   * $1.00), charged by what each AI request costs. Not tokens, whatever the
   * name says.
   */
  @OptionalNonNull()
  @IsInt()
  @Min(MIN_AI_TOKEN_BUDGET)
  // The `?` is load-bearing: this maps to an `optional` proto field, where
  // ABSENT and zero are different messages. The proto says it outright --
  // "absent takes the schema default rather than zero" -- so a default here
  // would create a tenant with no storage, or reset a quota on every PATCH.
  readonly monthlyAiTokenBudget?: number;
}

/** Everything the tenant-facing PATCH allows, PLUS quotas. */
export class UpdatePlatformOrganizationDto {
  @OptionalNonNull()
  @IsString()
  @MinLength(MIN_ORGANIZATION_NAME_LENGTH)
  @MaxLength(MAX_ORGANIZATION_NAME_LENGTH)
  @Transform(trimIfString)
  @NoEmoji()
  readonly name?: string;

  @OptionalNonNull()
  @IsString()
  @MinLength(MIN_ORGANIZATION_SLUG_LENGTH)
  @MaxLength(MAX_ORGANIZATION_SLUG_LENGTH)
  @PublishedMatches(ORGANIZATION_SLUG_PATTERN)
  // **Lowercased BEFORE the pattern, and that is a compatibility fix.**
  // class-transformer runs ahead of class-validator regardless of decorator
  // order, so `ACME-CORP` becomes `acme-corp` and passes. Without it the
  // pattern turned a request that used to succeed into a 400: the service has
  // done `.trim().toLowerCase()` on this field all along
  // (`platform.service.ts`), so uppercase was accepted and canonicalized, not
  // rejected. Moving the refusal earlier is right for `acme corp` and
  // `acme/corp`, which nothing ever fixed — it is not right for case.
  @Transform(lowerIfString)
  @Transform(trimIfString)
  readonly slug?: string;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_ORGANIZATION_DOMAIN_LENGTH)
  @Transform(trimIfString)
  readonly domain?: string;

  @OptionalNonNull()
  @IsInt()
  @Min(MIN_AGENT_SEATS)
  // The `?` is load-bearing: this maps to an `optional` proto field, where
  // ABSENT and zero are different messages. The proto says it outright --
  // "absent takes the schema default rather than zero" -- so a default here
  // would create a tenant with no storage, or reset a quota on every PATCH.
  readonly maxAgentSeats?: number;

  @OptionalNonNull()
  @IsInt()
  @Min(MIN_STORAGE_BYTES)
  // The `?` is load-bearing: this maps to an `optional` proto field, where
  // ABSENT and zero are different messages. The proto says it outright --
  // "absent takes the schema default rather than zero" -- so a default here
  // would create a tenant with no storage, or reset a quota on every PATCH.
  readonly maxStorageBytes?: number;

  /**
   * The AI allowance a month, in millionths of a US dollar (1000000 is
   * $1.00), charged by what each AI request costs. Not tokens, whatever the
   * name says.
   */
  @OptionalNonNull()
  @IsInt()
  @Min(MIN_AI_TOKEN_BUDGET)
  // The `?` is load-bearing: this maps to an `optional` proto field, where
  // ABSENT and zero are different messages. The proto says it outright --
  // "absent takes the schema default rather than zero" -- so a default here
  // would create a tenant with no storage, or reset a quota on every PATCH.
  readonly monthlyAiTokenBudget?: number;

  /**
   * Keep these limits when Stripe's events arrive (true), or let the next one
   * write the plan's grants back (false). Absent leaves the pin as it is.
   */
  @OptionalNonNull()
  @IsBoolean()
  readonly entitlementsPinned?: boolean;
}

/**
 * Put an organization on a negotiated plan: one with no Stripe product, not
 * Free. Its grants become the plan's, so applying the plan reaches it.
 */
export class AssignPlanDto {
  @IsUUID()
  readonly planId!: string;

  /**
   * Recorded in the audit log, with who assigned it. Required to assign; a
   * dry run may leave it out.
   */
  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_ADMIN_REASON_LENGTH)
  readonly reason?: string;
}

/** Release an assigned organization to self-service: no plan, the free tier's grants. */
export class ReleasePlanDto {
  /**
   * Recorded in the audit log, with who released it. Required to release; a
   * dry run may leave it out.
   */
  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_ADMIN_REASON_LENGTH)
  readonly reason?: string;
}

export class SetOrganizationStatusDto {
  @IsIn(Object.values(OrgStatus))
  readonly status!: OrgStatus;

  /** Required — the audit row is read months later by someone who was not there. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ADMIN_REASON_LENGTH)
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly reason!: string;
}

/**
 * A reason, required.
 *
 * This endpoint used to be routine tenant administration. Since billing
 * shipped it is BREAK-GLASS: `billing_cycle_start` follows Stripe's invoice
 * period, and its epoch is inside the Redis quota key, so rolling it by hand
 * desynchronizes the two AND hands the tenant a fresh AI budget. Neither
 * effect is visible in the response, which is why the audit row has to say who
 * did it and why.
 */
export class ResetBillingCycleDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ADMIN_REASON_LENGTH)
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly reason!: string;
}

export class OffboardOrganizationDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_ADMIN_REASON_LENGTH)
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly reason!: string;
}

export class CreateGlobalRoleDto {
  @IsString()
  @MinLength(MIN_ORGANIZATION_NAME_LENGTH)
  @MaxLength(MAX_ROLE_NAME_LENGTH)
  @Transform(trimIfString)
  @NoEmoji()
  readonly name!: string;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_ROLE_DESCRIPTION_LENGTH)
  @ApiPropertyOptional({ description: MARKDOWN_FIELD_CONTRACT })
  readonly description?: string;

  @IsArray()
  @ArrayMaxSize(PERMISSION_CODES.length)
  @IsIn(PERMISSION_CODES, { each: true })
  readonly permissionCodes!: PermissionCode[];
}

export class ListPlansQueryDto extends OmitType(SearchPaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(PLAN_SORTABLE_FIELDS)
  @ApiPropertyOptional({ enum: PLAN_SORTABLE_FIELDS })
  readonly sortBy: PlanSortableField = DEFAULT_SEARCH.SORT_BY;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  // A real default rather than `?`: `bool include_inactive = 2` has implicit
  // presence, so absent and `false` are the same message on the wire and the
  // `?` buys the layers below a branch that can never matter. The sibling
  // query DTOs in this file were already written this way.
  readonly includeInactive: boolean = false;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly includeDeleted: boolean = false;
}

export class CreatePlanPriceDto {
  // Length and CHARACTER CLASS, never a `^price_` prefix. Stripe's id format is
  // a convention rather than a documented contract, and a locally well-formed
  // id that does not exist fails identically to a malformed one — so prefix
  // matching adds a rule this repo would have to maintain against a third
  // party's naming and buys nothing. What is worth refusing at the edge is an
  // absurd string being carried into an API call.
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STRIPE_ID_LENGTH)
  @PublishedMatches(STRIPE_ID_PATTERN, {
    message: 'stripePriceId must be alphanumeric with _ or - separators',
  })
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly stripePriceId!: string;

  @IsString()
  @IsIn(PLAN_BILLING_INTERVALS)
  readonly interval!: PlanBillingInterval;
}

export class CreatePlanDto {
  @IsString()
  @IsNotEmpty()
  @NoEmoji()
  @MinLength(MIN_PLAN_NAME_LENGTH)
  @MaxLength(MAX_PLAN_NAME_LENGTH)
  @Transform(trimIfString)
  readonly name!: string;

  // Optional because a plan with NO Stripe product is legal and useful: the
  // negotiated enterprise agreement, assigned directly and invisible to
  // self-service.
  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_STRIPE_ID_LENGTH)
  // The same rule `stripePriceId` above already carries. It was missing here,
  // so the two Stripe ids in this file were validated to different depths — and
  // this one also accepted `''`, which is neither a product id nor a null.
  // Clearing is `clearStripeProductId`, never an empty string.
  @PublishedMatches(STRIPE_ID_PATTERN, {
    message: 'stripeProductId must be alphanumeric with _ or - separators',
  })
  readonly stripeProductId?: string;

  // Every grant REQUIRED, with no `@OptionalNonNull()` anywhere below. A plan states
  // every limit it grants, with no blanks — a plan that does not differentiate
  // on a dimension states the platform ceiling explicitly, which is a decision
  // recorded rather than inferred.
  @IsInt()
  @Min(MIN_AGENT_SEATS)
  readonly maxAgentSeats!: number;

  @IsInt()
  @Min(MIN_STORAGE_BYTES)
  readonly maxStorageBytes!: number;

  /**
   * The AI allowance a month, in millionths of a US dollar (1000000 is
   * $1.00), charged by what each AI request costs. Not tokens, whatever the
   * name says.
   */
  @IsInt()
  @Min(MIN_AI_TOKEN_BUDGET)
  readonly monthlyAiTokenBudget!: number;

  @IsString()
  @IsIn(AI_MODEL_TIERS)
  readonly aiModelTier!: AiModelTier;

  // Bounded by the PLATFORM ceiling, refused rather than clamped. A plan can
  // only narrow: `MAX_DOCUMENT_BYTES` protects the parser and is not sellable,
  // so a row trying to sell past it is a mistake worth an error rather than a
  // silently smaller number nobody notices.
  @IsInt()
  @Min(1)
  @Max(MAX_DOCUMENT_BYTES)
  readonly maxDocumentBytes!: number;

  @IsInt()
  @Min(1)
  @Max(MAX_ATTACHMENT_BYTES)
  readonly maxAttachmentBytes!: number;

  // A COUNT, bounded by the platform's own cap on the corpus. Refused rather
  // than clamped, for the reason the byte ceilings are: a plan that tries to
  // sell past the platform is a mistake worth an error.
  @IsInt()
  @Min(1)
  @Max(MAX_DOCUMENTS_PER_TENANT)
  readonly maxDocumentUploads!: number;

  // The one grant whose narrowing takes something away. Bounded by
  // `MAX_ANALYTICS_RANGE_DAYS`, which is what the rollup tables can answer.
  @IsInt()
  @Min(1)
  @Max(MAX_ANALYTICS_RANGE_DAYS)
  readonly maxAnalyticsRangeDays!: number;

  // Defaults to ACTIVE, and the default belongs HERE rather than in the mapper:
  // `bool is_active = 9` has implicit presence, so the DTO is the last layer
  // that can tell "unstated" from `false`. A plan created without the flag is
  // one somebody intends to sell; deactivating is the deliberate act.
  //
  // No `@ToBoolean()`: this is a JSON body, where `true` arrives as a boolean.
  // The transform exists for QUERY STRINGS, where everything is text.
  @OptionalNonNull()
  @IsBoolean()
  // The rule this file already states at `sortBy`: the plugin derives
  // `required` from TYPESCRIPT optionality, so a defaulted non-optional field
  // is published as mandatory and a generated client refuses to omit it.
  @ApiPropertyOptional({ default: true })
  readonly isActive: boolean = true;

  // `[]`, not `?`. A `repeated` field cannot express absent-versus-empty on the
  // wire at all, so the `?` buys nothing and costs every layer below a branch
  // on `undefined` — a plan created with no prices is the assigned-only plan,
  // which is a legitimate row rather than a missing one.
  @OptionalNonNull()
  @IsArray()
  @ArrayMaxSize(MAX_PLAN_PRICES)
  @ValidateNested({ each: true })
  @Type(() => CreatePlanPriceDto)
  @ApiPropertyOptional({ type: [CreatePlanPriceDto] })
  readonly prices: CreatePlanPriceDto[] = [];
}

/**
 * A PATCH, where **every `?` is load-bearing and none may become a default.**
 *
 * Every field here maps to an `optional` proto field, which distinguishes
 * absent from zero. A default on any of them rewrites that column on every
 * unrelated edit — a PATCH touching only `name` would also reset the seat
 * count, and the next apply would propagate it to every subscriber. The create
 * message uses plain scalars and answers the same question the other way.
 */
export class UpdatePlanDto {
  @OptionalNonNull()
  @IsString()
  @IsNotEmpty()
  @NoEmoji()
  @MinLength(MIN_PLAN_NAME_LENGTH)
  @MaxLength(MAX_PLAN_NAME_LENGTH)
  @Transform(trimIfString)
  readonly name?: string;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_STRIPE_ID_LENGTH)
  // The same rule `stripePriceId` above already carries. It was missing here,
  // so the two Stripe ids in this file were validated to different depths — and
  // this one also accepted `''`, which is neither a product id nor a null.
  // Clearing is `clearStripeProductId`, never an empty string.
  @PublishedMatches(STRIPE_ID_PATTERN, {
    message: 'stripeProductId must be alphanumeric with _ or - separators',
  })
  readonly stripeProductId?: string;

  // The explicit clear, because absent means "leave it": without this there is
  // no way to turn a sold plan back into an assigned one. Its existence is also
  // the tell for the rule above — a separate flag is only needed because absent
  // and cleared are different messages on this one.
  //
  // No `@ToBoolean()` and no default, for the same two reasons as the rest of
  // this class: it is a JSON body, and a default here would clear the product
  // id on every PATCH that did not mention it.
  @OptionalNonNull()
  @IsBoolean()
  readonly clearStripeProductId?: boolean;

  @OptionalNonNull()
  @IsInt()
  @Min(MIN_AGENT_SEATS)
  readonly maxAgentSeats?: number;

  @OptionalNonNull()
  @IsInt()
  @Min(MIN_STORAGE_BYTES)
  readonly maxStorageBytes?: number;

  /**
   * The AI allowance a month, in millionths of a US dollar (1000000 is
   * $1.00), charged by what each AI request costs. Not tokens, whatever the
   * name says.
   */
  @OptionalNonNull()
  @IsInt()
  @Min(MIN_AI_TOKEN_BUDGET)
  readonly monthlyAiTokenBudget?: number;

  @OptionalNonNull()
  @IsString()
  @IsIn(AI_MODEL_TIERS)
  readonly aiModelTier?: AiModelTier;

  @OptionalNonNull()
  @IsInt()
  @Min(1)
  @Max(MAX_DOCUMENT_BYTES)
  readonly maxDocumentBytes?: number;

  @OptionalNonNull()
  @IsInt()
  @Min(1)
  @Max(MAX_ATTACHMENT_BYTES)
  readonly maxAttachmentBytes?: number;

  @OptionalNonNull()
  @IsInt()
  @Min(1)
  @Max(MAX_DOCUMENTS_PER_TENANT)
  readonly maxDocumentUploads?: number;

  @OptionalNonNull()
  @IsInt()
  @Min(1)
  @Max(MAX_ANALYTICS_RANGE_DAYS)
  readonly maxAnalyticsRangeDays?: number;

  @OptionalNonNull()
  @IsBoolean()
  readonly isActive?: boolean;

  /**
   * Prices to put on the plan, in create's shape: each is read from Stripe
   * and must be of the plan's Stripe product. Absent or `[]`, none.
   */
  @OptionalNonNull()
  @IsArray()
  @ArrayMaxSize(MAX_PLAN_PRICES)
  @ValidateNested({ each: true })
  @Type(() => CreatePlanPriceDto)
  @ApiPropertyOptional({ type: [CreatePlanPriceDto] })
  readonly addPrices?: CreatePlanPriceDto[];

  /**
   * Stripe price ids to take off the plan. Refused while an organization's
   * live subscription is on one. Absent or `[]`, none.
   */
  @OptionalNonNull()
  @IsArray()
  @ArrayMaxSize(MAX_PLAN_PRICES)
  @IsString({ each: true })
  @MaxLength(MAX_STRIPE_ID_LENGTH, { each: true })
  @PublishedMatches(STRIPE_ID_PATTERN, {
    each: true,
    message:
      'each removePrices entry must be alphanumeric with _ or - separators',
  })
  readonly removePrices?: string[];
}

export class ApplyPlanQueryDto {
  // Defaults to FALSE, so an apply is what an unqualified POST does and a dry
  // run is asked for. The opposite default would make the destructive call the
  // one you get by forgetting a parameter.
  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly dryRun: boolean = false;
}

/**
 * The finance event range.
 *
 * **Both bounds required, and both inclusive.** `billing_events` never shrinks,
 * so the range is the only thing bounding the read — an optional `from` with a
 * sensible-looking default would walk the entire history on a page load. The
 * upper bound is `MAX_FINANCE_RANGE_DAYS`, checked in auth-service where the
 * query is.
 *
 * Dates rather than instants, matching `AnalyticsRangeQueryDto`: the series is
 * bucketed by UTC day and accepting a timestamp would invite a caller to
 * believe it selects a sub-day window, which does not exist.
 */
export class FinanceEventsQueryDto {
  // **Strings rather than `@Type(() => Date)`, and the third reason decides it.**
  //
  //   - `AnalyticsRangeQueryDto` already takes ISO date strings, and two range
  //     DTOs with two shapes is a difference a caller has to learn for no gain.
  //   - A `Date` on the DTO is exactly the invitation the docblock above refuses:
  //     the type would say an instant is accepted.
  //   - `FinanceService.range` builds `new Date(`${from}T00:00:00.000Z`)`
  //     EXPLICITLY in UTC. Handing it a `Date` moves that decision into
  //     class-transformer, where the string never appears and the UTC intent is
  //     invisible. The parse belongs where the timezone argument is written down.
  @PublishedMatches(ISO_DATE_PATTERN, {
    message: 'from must be a date (YYYY-MM-DD)',
  })
  readonly from!: string;

  @PublishedMatches(ISO_DATE_PATTERN, {
    message: 'to must be a date (YYYY-MM-DD)',
  })
  readonly to!: string;
}

// Live, though nothing below mentions it: the platform controller and client
// both import `RoleResponseDto` from HERE rather than from `roles/`. Deleting
// this line fails the build in both.
export { RoleResponseDto } from '../../../roles/dto/rest/role-response.dto';
