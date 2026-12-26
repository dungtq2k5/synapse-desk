import { ApiProperty } from '@nestjs/swagger';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  AnswerStatus,
  type AllowedAttachmentMimeType,
  type UploadMethod,
} from '@synapsedesk/contracts';
import { UserReferenceResponseDto } from '../../../../common/dto/rest/reference-response.dto';

/**
 * One passage an AI answer cited.
 *
 * Served on a message's `citations`, on the `ai:stream:done` frame, and on a
 * knowledge answer. A co-pilot draft serves a narrower pick of it —
 * `DraftCitationResponseDto`.
 */
export class CitationResponseDto {
  chunkId!: string;
  documentId!: string;
  documentTitle!: string;
  /**
   * The page this citation points at, or `null` when the source document has no
   * pages — a pasted text file, an HTML article. Never faked as 1.
   */
  pageNumber!: number | null;
  /** The retrieval key the citation resolves through. */
  vectorPointId!: string;
}

export class AttachmentResponseDto {
  id!: string;
  /** Null for a file on the ticket's opening, which has no message. */
  messageId!: string | null;
  /** The ticket the file belongs to, through its message or directly. */
  ticketId!: string;
  fileName!: string;
  /** An internal object path today; a signed URL once storage-service lands. */
  fileUrl!: string;
  fileSizeBytes!: number;
  @ApiProperty({ enum: ALLOWED_ATTACHMENT_MIME_TYPES })
  mimeType!: AllowedAttachmentMimeType;
  createdAt!: Date;
}

/**
 * A message as the REST API returns it.
 *
 * `attachments` is REST-only: the URLs are internal object paths, so the
 * GraphQL `TicketMessage` deliberately omits them.
 *
 * A non-null `redactedAt` means `content` holds the placeholder rather than
 * what was written — branch on the flag, not on the string.
 */
export class MessageResponseDto {
  id!: string;
  ticketId!: string;
  /** null for an AI-generated message — no user wrote it. */
  senderId!: string | null;
  /**
   * Who wrote the message, resolved from `senderId`. Always null for an
   * AI-generated message: no user wrote it. For a human message, null when it could not be resolved: auth-service did not answer, or the id
   * names nobody (a deleted user or department). A client shows "Unknown"
   * for it.
   */
  sender!: UserReferenceResponseDto | null;
  content!: string;
  isAiGenerated!: boolean;
  isInternalNote!: boolean;
  modelName!: string | null;
  promptTokens!: number | null;
  completionTokens!: number | null;
  editedAt!: Date | null;
  redactedAt!: Date | null;
  createdAt!: Date;
  /**
   * When the caller may still edit this message, or `null` when they can't:
   * the sender until the edit window closes; a moderator editing an internal
   * note has no window, which reads as `9999-12-31T23:59:59.999Z`. Offer Edit
   * while it's ahead.
   */
  editableUntil!: Date | null;
  /**
   * The `clientMessageId` the caller sent this message with, so a client that
   * never got the answer knows its message was stored. `null` for a message
   * somebody else sent, and for one sent without an id.
   */
  clientMessageId!: string | null;
  attachments!: AttachmentResponseDto[];
  /**
   * Kept OUT of AI prompts: the assistant refused it. The message itself stays
   * visible in the thread.
   */
  excludedFromAiContext!: boolean;
  /**
   * What the generation concluded.
   *
   * `null` for a human message, and also for a status this build cannot name.
   */
  answerStatus!: AnswerStatus | null;
  /**
   * What an AI answer cited.
   *
   * `null` for a human message and for an AI message written before citations
   * were stored; `[]` for an answer that cited nothing.
   */
  citations!: CitationResponseDto[] | null;
}

/**
 * What a create answers with.
 *
 * A wrapper because a create now has a second outcome: an attachment whose
 * confirm failed is **skipped and named**, and the message is created anyway.
 * The presign record lives ten minutes and a user writing a careful ticket
 * around a screenshot takes longer than that often enough — so this list is
 * routinely non-empty for an honest caller, not only for a forged path.
 *
 * Never merged into {@link MessageResponseDto}: every read would then carry a
 * field only a create can populate.
 */
export class CreateMessageResponseDto {
  message!: MessageResponseDto;
  /**
   * File NAMES, never object paths and never contents — the same rule the AI's
   * own skipped list follows, and for the same reason: a user reads this.
   */
  skippedAttachments!: string[];
}

/**
 * A presigned direct-to-storage upload for a message attachment.
 *
 * The message-module counterpart of {@link PresignDocumentResponseDto}.
 */
export class PresignAttachmentResponseDto {
  uploadUrl!: string;
  /**
   * How to send the bytes to `uploadUrl`, with `uploadHeaders`: `PUT` to a
   * signed URL, or `POST` to the local Storage emulator.
   */
  uploadMethod!: UploadMethod;
  /**
   * The headers to send with the bytes, exactly as given: `Content-Type`, and
   * on a real bucket `x-goog-content-length-range`, signed into the URL so
   * Google refuses a body larger than the declared size.
   */
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  uploadHeaders!: Record<string, string>;
  objectPath!: string;
  expiresAt!: Date;
}

/**
 * A file confirmed at upload: the path to send as `attachments[].objectPath`
 * (it has left `pending/`), and what storage read back from the object.
 */
export class ConfirmedUploadResponseDto {
  objectPath!: string;
  sizeBytes!: number;
  @ApiProperty({ enum: ALLOWED_ATTACHMENT_MIME_TYPES })
  contentType!: AllowedAttachmentMimeType;
}
