import { MARKDOWN_FIELD_CONTRACT } from '../../../../common/config/markdown-contract.config';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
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
  ValidateNested,
} from 'class-validator';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_MESSAGE_CONTENT_LENGTH,
  MAX_OBJECT_PATH_LENGTH,
  type AllowedAttachmentMimeType,
  TICKET_MESSAGE_SORTABLE_FIELDS,
  type TicketMessageSortableField,
  DEFAULT_SEARCH,
} from '@synapsedesk/contracts';
import { trimIfString } from '@synapsedesk/core';
import { SearchPaginationDto } from '../../../../common/dto/rest/search-pagination.dto';
import { NotFromInternalNote } from '../../../../common/decorators/not-from-internal-note.decorator';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';

export class ListMessagesQueryDto extends OmitType(SearchPaginationDto, [
  'sortBy',
] as const) {
  @OptionalNonNull()
  @IsString()
  @IsIn(TICKET_MESSAGE_SORTABLE_FIELDS)
  // The plugin derives `required` from TypeScript optionality, so a defaulted
  // field needs this to be documented as optional.
  @ApiPropertyOptional()
  readonly sortBy: TicketMessageSortableField = DEFAULT_SEARCH.SORT_BY;
}

export class CreateMessageDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_MESSAGE_CONTENT_LENGTH)
  @Transform(trimIfString)
  @ApiProperty({ description: MARKDOWN_FIELD_CONTRACT })
  readonly content!: string;

  /**
   * Agent-only, enforced in ticket-service rather than by a route permission:
   * the route itself must stay open to end users, who post ordinary replies
   * through it.
   */
  @OptionalNonNull()
  @IsBoolean()
  @ApiPropertyOptional()
  readonly isInternalNote: boolean = false;

  /**
   * Ask the assistant to answer after this message lands. The answer is posted
   * to the thread, so an internal note can't ask for one: 400.
   *
   * Two writes, never one: the answer can fail without losing what the human
   * typed.
   */
  @OptionalNonNull()
  @IsBoolean()
  @NotFromInternalNote()
  @ApiPropertyOptional()
  readonly invokeAi: boolean = false;

  /**
   * Objects already uploaded, bound to this message as it is created
   *
   *
   * **This is the ordering that makes a first-turn attachment readable.**
   * Presign then confirm-against-a-message meant the row could only exist after
   * the message did, while `invokeAi` runs during the create — so the very
   * screenshot the question was about arrived a moment too late to be seen.
   *
   * A path that fails its confirm comes back in `skippedAttachments` and the
   * message is still created, and that is why that is the only safe outcome.
   */
  @OptionalNonNull()
  @IsArray()
  @ArrayMaxSize(MAX_ATTACHMENTS_PER_MESSAGE)
  @ValidateNested({ each: true })
  @Type(() => NewAttachmentDto)
  @ApiPropertyOptional()
  readonly attachments: NewAttachmentDto[] = [];

  /**
   * The `ai_generations` row this reply came from — `AiDraftResponseDto`'s
   * `generationId`, handed back.
   *
   * Send it when posting an AI-drafted reply so the draft is recorded ACCEPTED
   * or EDITED rather than DISCARDED. Absent for an ordinary reply.
   */
  @OptionalNonNull()
  @IsUUID()
  readonly generatedFromId?: string;

  /**
   * The client's own id for this message. Posting again with the same one, as
   * a client does when the first reply was lost, answers the message already
   * stored rather than storing a second.
   */
  @OptionalNonNull()
  @IsUUID()
  readonly clientMessageId?: string;
}

/**
 * One uploaded object, waiting to be bound.
 *
 * **No size and no MIME type**, deliberately: both are read back from the
 * object at confirm rather than taken from the client. Accepting them here
 * would invite a row that records whatever the caller felt like claiming — the
 * rule `confirmAttachment` already states and this must not quietly undo.
 */
export class NewAttachmentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_OBJECT_PATH_LENGTH)
  @Transform(trimIfString)
  readonly objectPath!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ATTACHMENT_FILE_NAME_LENGTH)
  @Transform(trimIfString)
  readonly fileName!: string;
}

/**
 * An upload just finished, by the path its presign gave: confirmed now, while
 * the person is still writing, so the write that sends it only binds it.
 */
export class ConfirmAttachmentUploadDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_OBJECT_PATH_LENGTH)
  @Transform(trimIfString)
  readonly objectPath!: string;
}

export class UpdateMessageDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_MESSAGE_CONTENT_LENGTH)
  @Transform(trimIfString)
  @ApiProperty({ description: MARKDOWN_FIELD_CONTRACT })
  readonly content!: string;
}

/** Step 5 of presign → upload → confirm: the client says the bytes landed. */
export class ConfirmAttachmentDto {
  /**
   * Echoed back from the presign response.
   *
   * Not shape-validated here on purpose: ticket-service passes it to
   * storage-service, which checks it against the PendingUpload it recorded — a
   * real authorization check rather than a syntactic one. A regex here would
   * only reject well-formed paths that were never authorized, which is exactly
   * the case the real check catches better.
   */
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_OBJECT_PATH_LENGTH)
  readonly objectPath!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ATTACHMENT_FILE_NAME_LENGTH)
  @Transform(trimIfString)
  readonly fileName!: string;
}

export class UploadAttachmentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_ATTACHMENT_FILE_NAME_LENGTH)
  @Transform(trimIfString)
  readonly fileName!: string;

  /**
   * An allowlist, never a denylist. A denylist is a promise to have thought of
   * every dangerous type, which is not a promise anyone can keep.
   */
  @IsIn(ALLOWED_ATTACHMENT_MIME_TYPES)
  readonly mimeType!: AllowedAttachmentMimeType;

  /**
   * Declared by the client, and held to twice downstream: a real bucket's
   * signed URL carries it as `x-goog-content-length-range`, so Google refuses
   * a larger body before storing it, and storage-service's confirm deletes
   * and refuses an object larger than declared (the emulator's path too).
   * Checking it here turns "upload 2 GB, then be refused" into an immediate
   * refusal, and documents the cap in the API contract.
   */
  @IsInt()
  @Min(1)
  @Max(MAX_ATTACHMENT_BYTES)
  readonly fileSizeBytes!: number;
}
