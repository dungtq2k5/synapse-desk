import { QueryDate } from '../../../../common/decorators/query-date.decorator';
import { IsIn, IsObject, IsUUID, IsString } from 'class-validator';
import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import {
  AUDIT_ACTIONS,
  AuditAction,
  AuditResourceType,
  AUDIT_LOG_SORTABLE_FIELDS,
  type AuditLogSortableField,
  DEFAULT_SEARCH,
} from '@synapsedesk/contracts';
import { PaginationDto } from '../../../../common/dto/rest/pagination.dto';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';
import { PublishedIsoDay } from '../../../../common/decorators/published-validators.decorator';

// **No `searchTerm`, and that is the change.**
//
// It was inherited, advertised in Swagger, accepted, and never used — an audit
// search that returned an unfiltered page reads as "nothing else matched"
// (known-gaps #6). `action` and `resourceType` are already exact filters drawn
// from an allowlist, so there is no free-text column here worth searching.
//
// Extending `PaginationDto` makes the parameter a 400 naming the property
// rather than a silent no-op. Part of the pre-client clearing — see
// `PaginationDto`.
export class ListAuditLogsQueryDto extends OmitType(PaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(AUDIT_LOG_SORTABLE_FIELDS)
  // The plugin derives `required` from TypeScript optionality, so a defaulted
  // field needs this to be documented as optional.
  @ApiPropertyOptional()
  readonly sortBy: AuditLogSortableField = DEFAULT_SEARCH.SORT_BY;

  // `@IsIn` is load-bearing, not decoration: an unrecognized value maps to the
  // proto's UNSPECIFIED, which the service reads as "no filter" -- so
  // `?action=SOME_FUTURE_ACTION` would return EVERYTHING and read as a match.
  // 400 is the honest answer to a filter this build cannot apply.
  @OptionalNonNull()
  @IsIn(AUDIT_ACTIONS)
  readonly action?: AuditAction;

  @OptionalNonNull()
  @IsUUID('4')
  readonly userId?: string;

  // Case-sensitive on purpose. A blanket upper-casing transform across the 44
  // `@IsIn` fields would break the ones whose vocabularies are lower-case —
  // `OCR_LANGUAGES` (`en`, `vi`) and `DOCUMENT_FILE_TYPES` (`pdf`, `txt`).
  @OptionalNonNull()
  @IsIn(Object.values(AuditResourceType))
  readonly resourceType?: AuditResourceType;

  @OptionalNonNull()
  @IsUUID('4')
  readonly resourceId?: string;

  @OptionalNonNull()
  @QueryDate()
  readonly from?: Date;

  @OptionalNonNull()
  @QueryDate()
  readonly to?: Date;
}

/**
 * `POST /audit-logs/export`.
 *
 * The range is required and bounded — `MAX_EXPORT_SPAN_DAYS` at the service —
 * because the byte bound counts rows while a span counts days, and neither
 * alone holds the line.
 */
export class CreateAuditLogExportDto {
  @PublishedIsoDay()
  readonly from!: string;

  @PublishedIsoDay()
  readonly to!: string;

  /** `action`, `resourceType`, `userId` — refused per kind at the service. */
  @OptionalNonNull()
  @IsObject()
  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  readonly filters?: Record<string, string>;
}
