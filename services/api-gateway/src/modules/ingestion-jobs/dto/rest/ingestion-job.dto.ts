import { IsIn, IsUUID, IsString } from 'class-validator';
import {
  IngestionJobStatus,
  INGESTION_JOB_STATUSES,
  INGESTION_JOB_SORTABLE_FIELDS,
  type IngestionJobSortableField,
  DEFAULT_SEARCH,
} from '@synapsedesk/contracts';
import { PaginationDto } from '../../../../common/dto/rest/pagination.dto';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';
import { OmitType, ApiPropertyOptional } from '@nestjs/swagger';

/** Query for `GET /ingestion-jobs`. */
export class ListIngestionJobsQueryDto extends OmitType(PaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(INGESTION_JOB_SORTABLE_FIELDS)
  // The plugin derives `required` from TypeScript optionality, so a defaulted
  // field needs this to be documented as optional.
  @ApiPropertyOptional()
  readonly sortBy: IngestionJobSortableField = DEFAULT_SEARCH.SORT_BY;

  @OptionalNonNull()
  @IsIn(INGESTION_JOB_STATUSES)
  readonly status?: IngestionJobStatus;

  @OptionalNonNull()
  @IsUUID()
  readonly documentId?: string;
}
