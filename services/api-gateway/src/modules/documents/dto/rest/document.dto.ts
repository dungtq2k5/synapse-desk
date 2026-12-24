import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  ALLOWED_DOCUMENT_MIME_TYPES,
  DOCUMENT_CHUNK_SORTABLE_FIELDS,
  type SortOrder,
  OCR_LANGUAGES,
  DOCUMENT_FLAG_SEVERITIES,
  MAX_FLAG_RESOLUTION_COMMENT_LENGTH,
  DOCUMENT_FLAG_TYPES,
  DocumentFlagSeverity,
  DocumentFlagType,
  DOCUMENT_STATUSES,
  DocumentStatus,
  MAX_DOCUMENT_BYTES,
  MAX_OCR_LANGUAGES,
  MAX_DOCUMENT_TITLE_LENGTH,
  MAX_OBJECT_PATH_LENGTH,
  type AllowedDocumentMimeType,
  type OcrLanguage,
  DOCUMENT_FILE_TYPES,
  type DocumentFileType,
  SORT_ORDER_OPTIONS,
  DOCUMENT_SORTABLE_FIELDS,
  type DocumentSortableField,
  DEFAULT_SEARCH,
  DOCUMENT_FLAG_SORTABLE_FIELDS,
  type DocumentFlagSortableField,
  type DocumentChunkSortableField,
} from '@synapsedesk/contracts';
import {
  normalizeStringArray,
  lowerIfString,
  trimIfString,
} from '@synapsedesk/core';
import { AtMostOneNonLatinScript } from '../../../../common/decorators/at-most-one-non-latin-script.decorator';
import { PaginationDto } from '../../../../common/dto/rest/pagination.dto';
import { SearchPaginationDto } from '../../../../common/dto/rest/search-pagination.dto';
import { ToBoolean } from '../../../../common/decorators/to-boolean.decorator';
import {
  MAX_DOCUMENT_DEPARTMENTS,
  MAX_UPLOAD_FILE_NAME_LENGTH,
} from '../../../../common/config/dto.config';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';

export class PresignDocumentDto {
  /** The document's MIME type. Must be one the parser accepts. */
  // Mirrored from storage-service's `PURPOSE_POLICY[DOCUMENT]`. Widen BOTH:
  // this one only saves a network hop, that one is the real check.
  @IsIn(ALLOWED_DOCUMENT_MIME_TYPES)
  readonly contentType!: AllowedDocumentMimeType;

  @IsInt()
  @Min(1)
  @Max(MAX_DOCUMENT_BYTES)
  readonly sizeBytes!: number;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_UPLOAD_FILE_NAME_LENGTH)
  @Transform(trimIfString)
  readonly fileName!: string;

  /**
   * The document this upload will replace, for a replace's presign. It isn't
   * charged against the document limit, and its pending file (which the
   * replace supersedes) leaves the storage total. Requires
   * `document.update`; an id the caller can't update answers 404, like a
   * missing document.
   */
  @OptionalNonNull()
  @IsUUID('4')
  @ApiPropertyOptional()
  readonly replaceDocumentId?: string;
}

export class ConfirmDocumentDto {
  /** The object path, echoed back from the presign response. */
  // Deliberately not shape-validated: storage-service checks it against the
  // `PendingUpload` it recorded, which is an authorization check, not a
  // syntactic one. A regex here would only reject well-formed paths.
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_OBJECT_PATH_LENGTH)
  readonly objectPath!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_DOCUMENT_TITLE_LENGTH)
  @Transform(trimIfString)
  readonly title!: string;

  /**
   * Defaults TRUE, matching RDM Table 17.
   *
   * The permissive default is deliberate and worth stating: a knowledge base
   * whose documents defaulted to invisible would look broken to everyone who
   * did not also configure departments, and the failure mode of the other
   * default — a document nobody can find — is a support ticket rather than a
   * disclosure. Restricting is then an explicit act.
   */
  @OptionalNonNull()
  @IsBoolean()
  @ApiPropertyOptional()
  readonly isOrganizationWide: boolean = true;

  @OptionalNonNull()
  @IsArray()
  @ArrayMaxSize(MAX_DOCUMENT_DEPARTMENTS)
  @IsUUID('4', { each: true })
  @ApiPropertyOptional()
  readonly departmentIds: string[] = [];

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_UPLOAD_FILE_NAME_LENGTH)
  @Transform(trimIfString)
  readonly fileName?: string;

  /**
   * ISO 639-1 codes for OCR, if the uploader knows them.
   *
   * An advanced field: leave it empty unless the upload is known to be scanned.
   * `[]` and absent are the same thing, and the parser falls back to `eng`.
   */
  @OptionalNonNull()
  // **Lower-cased and de-duplicated before validation**, order preserved.
  //
  // Case: BCP 47 defines language tags as case-insensitive and merely
  // conventionally lower-case, so `VI` is not a mistake a caller can see —
  // without this it is a 400. The worse half is anything that reaches the parser
  // without passing through here: `TESSERACT_CODE_BY_LANGUAGE['VI']` is
  // `undefined`, gets filtered out, and the document is silently OCR'd in
  // English.
  //
  // Duplicates: `tesseract -l eng+eng` exits 0, so nothing downstream would ever
  // complain — but `['vi','vi','vi','vi']` spends the whole `MAX_OCR_LANGUAGES`
  // budget on one language, and that cap is a CPU bound. `@ArrayUnique` would
  // instead 400 a request whose intent is unambiguous.
  //
  // Order is preserved because this list is an ordered PREFERENCE: English first
  // on a Vietnamese document measured 2.41% character error against 0.00%.
  @Transform(normalizeStringArray)
  @IsArray()
  // Four, from the measurement recorded at `MAX_OCR_LANGUAGES` — extra
  // languages cost time rather than accuracy, so the cap is a CPU bound.
  @ArrayMaxSize(MAX_OCR_LANGUAGES)
  @IsIn(OCR_LANGUAGES, { each: true })
  @AtMostOneNonLatinScript()
  // **Options, not a bare `@ApiPropertyOptional()`.** The swagger plugin infers
  // an array of a union-literal type as a nested array and writes a BOOLEAN
  // `required` inside `items` — invalid OpenAPI, published as `string[][]`,
  // and mandatory despite the decorator. Naming `isArray` and `enum` is what
  // makes the inference unnecessary; `departmentIds: string[]` beside this
  // needs none of it, because `string` is not a union.
  @ApiPropertyOptional({ isArray: true, enum: OCR_LANGUAGES, default: [] })
  readonly ocrLanguages: OcrLanguage[] = [];
}

/**
 * The body of `POST /documents/:id/replace` — `ConfirmDocumentDto` minus the
 * fields a replacement does not set.
 *
 * No title, scope or department ids: replace swaps the FILE and leaves the
 * document's identity alone. `PATCH /documents/:id` and
 * `PUT /documents/:id/departments` are the routes for those.
 */
// No `contentType` and no `sizeBytes`, here or on `ConfirmDocumentDto`: both
// are read back from the object's own metadata at confirm. On the wire they
// would be numbers the caller invented about a file the caller uploaded.
export class ReplaceDocumentDto {
  /** The object path, echoed back from the presign response. */
  // Deliberately not shape-validated, exactly as on `ConfirmDocumentDto`:
  // storage-service checks it against the `PendingUpload` it recorded, which is
  // an authorization check rather than a syntactic one.
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_OBJECT_PATH_LENGTH)
  readonly objectPath!: string;

  /**
   * ISO 639-1 codes for OCR, if the uploader knows them.
   *
   * Re-declared rather than inherited, and NOT carried over from the document
   * being replaced: reading a scan in the wrong language is one of the main
   * reasons to replace one, so the previous value is exactly what a caller may
   * be here to change. Absent means `[]`, which is the `eng` fallback — the
   * same meaning it has on confirm.
   */
  @OptionalNonNull()
  @Transform(normalizeStringArray)
  @IsArray()
  @ArrayMaxSize(MAX_OCR_LANGUAGES)
  @IsIn(OCR_LANGUAGES, { each: true })
  @AtMostOneNonLatinScript()
  // **Options, not a bare `@ApiPropertyOptional()`.** The swagger plugin infers
  // an array of a union-literal type as a nested array and writes a BOOLEAN
  // `required` inside `items` — invalid OpenAPI, published as `string[][]`,
  // and mandatory despite the decorator. Naming `isArray` and `enum` is what
  // makes the inference unnecessary; `departmentIds: string[]` beside this
  // needs none of it, because `string` is not a union.
  @ApiPropertyOptional({ isArray: true, enum: OCR_LANGUAGES, default: [] })
  readonly ocrLanguages: OcrLanguage[] = [];
}

export class UpdateDocumentDto {
  @OptionalNonNull()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_DOCUMENT_TITLE_LENGTH)
  @Transform(trimIfString)
  readonly title?: string;

  @OptionalNonNull()
  @IsBoolean()
  readonly isOrganizationWide?: boolean;
}

export class SetDocumentDepartmentsDto {
  /**
   * The FULL replacement set, not a delta.
   *
   * Replacement rather than add/remove because the fan-out ordering (
   * The fan-out ordering turns on whether a change restricts, and that is answerable from a
   * before/after pair but not from a stream of deltas applied in unknown order.
   */
  @IsArray()
  @ArrayMaxSize(MAX_DOCUMENT_DEPARTMENTS)
  @IsUUID('4', { each: true })
  readonly departmentIds!: string[];
}

export class ListDocumentsQueryDto extends OmitType(SearchPaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(DOCUMENT_SORTABLE_FIELDS)
  // The plugin derives `required` from TypeScript optionality, so a defaulted
  // field needs this to be documented as optional.
  @ApiPropertyOptional()
  readonly sortBy: DocumentSortableField = DEFAULT_SEARCH.SORT_BY;

  @OptionalNonNull()
  @IsIn(DOCUMENT_STATUSES)
  readonly status?: DocumentStatus;

  @OptionalNonNull()
  @IsUUID('4')
  readonly departmentId?: string;

  @OptionalNonNull()
  @IsIn(DOCUMENT_FILE_TYPES)
  // The stored values are lowercase, so `?fileType=PDF` would otherwise 400 on
  // a filter the caller spelled reasonably. `@IsIn` still owns the SET.
  @Transform(lowerIfString)
  readonly fileType?: DocumentFileType;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly includeDeleted: boolean = false;
}

/**
 * The body all three resolve routes share.
 *
 * One DTO rather than three: `dismiss`, `fixed` and `replaced` differ in the
 * resolution the ROUTE supplies, never in what the client sends. The rule that
 * `dismiss` requires a comment is enforced in ingestion-service, where the
 * write is — a `@IsNotEmpty` here could only express it by splitting this into
 * two shapes.
 */
export class ResolveDocumentFlagDto {
  @OptionalNonNull()
  @IsString()
  // `@MaxLength` measures what this produced. Transformation is a separate
  // pass — `plainToInstance` before the validators, whatever order the
  // decorators sit in — so without this a comment exactly at the cap with a
  // trailing newline is a 400 the caller cannot see the cause of.
  @Transform(trimIfString)
  @MaxLength(MAX_FLAG_RESOLUTION_COMMENT_LENGTH)
  @ApiPropertyOptional({ maxLength: MAX_FLAG_RESOLUTION_COMMENT_LENGTH })
  readonly comment?: string;
}

/**
 * The flag worklist filter.
 *
 * `type` accepts EVERY member of `DocumentFlagType` and any number of them.
 * `UNRETRIEVED` and `UNCITED` were once one flag under a name that fitted only
 * the first, and a filter that offered only `UNCITED` would quietly re-merge
 * them: the type nobody can select is the type nobody sees.
 *
 * **No `searchTerm`**, unlike `ListDocumentsQueryDto` above. Every filter here
 * is typed — `flagType` is refused outright when unknown — and the free-text
 * term was inherited, advertised and ignored (known-gaps #6). Refusing it is
 * the same answer this DTO already gives an unknown flag type. Part of the
 * pre-client clearing — see `PaginationDto`.
 */
export class ListDocumentFlagsQueryDto extends OmitType(PaginationDto, [
  'sortBy',
] as const) {
  // `detectedAt`, because the base default is `createdAt` and the service
  // allowlists exactly one sortable column here. Left unoverridden, a request
  // with NO query parameters at all — every default call from the UI — would
  // 400.
  @OptionalNonNull()
  @IsString()
  @IsIn(DOCUMENT_FLAG_SORTABLE_FIELDS)
  // The plugin derives `required` from TypeScript optionality, so a defaulted
  // field needs this to be documented as optional.
  @ApiPropertyOptional()
  readonly sortBy: DocumentFlagSortableField = 'detectedAt';

  @OptionalNonNull()
  // A single `?type=UNCITED` arrives as a string, not an array. Normalizing
  // here rather than in the client keeps `@IsIn` meaningful for both shapes.
  @Transform(
    ({ value }) =>
      value === undefined ? undefined : Array.isArray(value) ? value : [value], // NOSONAR
  )
  @IsArray()
  @IsIn(DOCUMENT_FLAG_TYPES, { each: true })
  @ApiPropertyOptional()
  readonly type: DocumentFlagType[] = [];

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly includeResolved: boolean = false;

  @OptionalNonNull()
  @IsIn(DOCUMENT_FLAG_SEVERITIES)
  @ApiPropertyOptional()
  readonly severity?: DocumentFlagSeverity;

  @OptionalNonNull()
  @IsUUID('4')
  @ApiPropertyOptional()
  readonly documentId?: string;
}

/**
 * A document's chunks, a page at a time, in reading order by default.
 *
 * Its own query, not the document list's: a chunk sorts by `chunkIndex` only,
 * and the list's filters (status, department, type, deleted, search) mean
 * nothing here, so sending one is refused like any unknown field.
 */
export class ListDocumentChunksQueryDto extends PaginationDto {
  /** `chunkIndex`, the only column a chunk sorts by. */
  @IsIn(DOCUMENT_CHUNK_SORTABLE_FIELDS)
  @ApiPropertyOptional({
    enum: DOCUMENT_CHUNK_SORTABLE_FIELDS,
    default: 'chunkIndex',
  })
  override readonly sortBy: DocumentChunkSortableField = 'chunkIndex';

  /** Ascending by default: the passages in the order they read. */
  @ApiPropertyOptional({ enum: SORT_ORDER_OPTIONS, default: 'ASC' })
  override readonly sortOrder: SortOrder = 'ASC';
}
