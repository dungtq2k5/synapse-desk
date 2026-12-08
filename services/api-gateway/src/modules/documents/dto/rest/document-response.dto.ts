import { ApiProperty } from '@nestjs/swagger';
import {
  DocumentFlagResolution,
  DocumentFlagSeverity,
  DocumentStatus,
  IngestionErrorCode,
  IngestionJobStatus,
  IngestionWaitingReason,
  type DocumentFileType,
  type DocumentFlagType,
  type OcrLanguage,
} from '@synapsedesk/contracts';
import type { UploadMethod } from '@synapsedesk/grpc-proto';

/** The part of a document's newest ingestion attempt a list row needs. */
export class LatestIngestionJobResponseDto {
  status!: IngestionJobStatus;
  /** Why a `QUEUED` attempt waits; `null` is an ordinary queue. */
  waitingReason!: IngestionWaitingReason | null;
  /** Why a `FAILED` attempt failed; `null` on one that hasn't failed. */
  errorCode!: IngestionErrorCode | null;
}

/**
 * A document as the REST API returns it.
 *
 * **REST only.** The schema's `type Document` is `DocumentResponseGqlDto` in
 * `./graphql/`; `document-response.contract.spec.ts` checks the two agree and
 * records `fileUrl` and `deletedById` as deliberate REST-only fields.
 */
export class DocumentResponseDto {
  id!: string;
  organizationId!: string;
  createdById!: string;
  title!: string;
  /** An internal object path today; a signed URL only via `/download`. */
  fileUrl!: string;
  /**
   * The stored EXTENSION — `pdf`, `txt`, `md` — never the MIME type.
   *
   * `bin` is a real member: any accepted type with no extension mapping is
   * filed under it, as is a value this build does not recognise.
   */
  fileType!: DocumentFileType;
  /**
   * ISO 639-1 codes the uploader declared for OCR.
   *
   * `[]` means "not specified" — never `null`, so absent and empty are one
   * value all the way to the client.
   */
  ocrLanguages!: OcrLanguage[];
  fileSizeBytes!: number;
  isOrganizationWide!: boolean;
  status!: DocumentStatus;
  departmentIds!: string[];
  chunkCount!: number;
  createdAt!: Date;
  updatedAt!: Date;
  deletedAt!: Date | null;
  deletedById!: string | null;
  /**
   * The newest ingestion attempt, `null` when there is none. A document that
   * already answers stays `INDEXED` while an update runs and after one fails,
   * so this is what says an update is running, waiting or failed.
   */
  latestJob!: LatestIngestionJobResponseDto | null;
}

export class DocumentChunkResponseDto {
  id!: string;
  documentId!: string;
  chunkIndex!: number;
  contentText!: string;
  pageNumber!: number | null;
  tokenCount!: number;
  /** null until the Qdrant upsert has written it back — i.e. not yet retrievable. */
  vectorPointId!: string | null;
  createdAt!: Date;
}

export class DocumentFlagResponseDto {
  id!: string;
  documentId!: string;
  /** The flagged document's title, joined in so the list reads as a worklist. */
  documentTitle!: string;
  /**
   * What kind of attention this document needs, or `null` when the value is one
   * this build does not recognise — the same nullability
   * {@link DocumentResponseDto.status} carries, and for the same reason.
   */
  flagType!: DocumentFlagType;
  severity!: DocumentFlagSeverity;
  detail!: string;
  confidenceScore!: number | null;
  detectedAt!: Date;
  /** `null` while the flag is open. */
  resolvedAt!: Date | null;
  /** A bare id — the gateway does not hydrate it into a user. */
  resolvedById!: string | null;
  /** `null` while the flag is open, which is what an open flag sends. */
  resolution!: DocumentFlagResolution | null;
  resolutionComment!: string | null;
  relatedDocumentId!: string | null;
  relatedChunkId!: string | null;
}

export class PresignDocumentResponseDto {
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

export class DownloadDocumentResponseDto {
  downloadUrl!: string;
  expiresAt!: Date;
}

export class StorageUsageResponseDto {
  usedBytes!: number;
  limitBytes!: number;
  documentCount!: number;
}

/** The departments a single document is scoped to. */
export class DocumentDepartmentsResponseDto {
  readonly departmentIds!: string[];
}
