import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ClientGrpc, ClientProxy, RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  CallerContext,
  GRPC_DEADLINE_MS,
  packRequestContext,
  STORAGE_GRPC_CLIENT,
  STORAGE_SERVICE_NAME,
  StoragePurpose as ProtoStoragePurpose,
  StorageServiceClient,
  requireProtoTimestamp,
  resolveReadUrl,
  type PresignedUpload,
  uploadMethodOf,
  resolveReadUrls,
  downloadStorageObject,
  DeleteObjectOutcome,
} from '@synapsedesk/grpc-proto';
import {
  INGEST_DEADLINE_MS,
  SupersededReason,
  systemContext,
} from '@synapsedesk/contracts';
import {
  formatErrorMsg,
  NATS_CLIENT,
  requireActor,
  grpcStatusCodeOf,
  emitObjectSuperseded,
  storageClientError,
} from '@synapsedesk/nest-common';

/**
 * ticket-service's view of storage — presign, confirm, resolve, and the
 * fire-and-forget delete.
 *
 * Wrapping the raw client rather than injecting it into `UsersService` keeps
 * two things in one place: the deadline on every call, and the decision that a
 * FAILED RESOLVE is not an error. That second one matters more than it looks —
 * see `resolveReadUrls`.
 */
@Injectable()
export class StorageReferenceService implements OnModuleInit {
  private readonly logger = new Logger(StorageReferenceService.name);

  private storageService!: StorageServiceClient;

  constructor(
    @Inject(STORAGE_GRPC_CLIENT) private readonly client: ClientGrpc,
    @Inject(NATS_CLIENT) private readonly nats: ClientProxy,
  ) {}

  onModuleInit(): void {
    this.storageService =
      this.client.getService<StorageServiceClient>(STORAGE_SERVICE_NAME);
  }

  /**
   * Whose file this is: a ticket's, or, before the ticket exists, the
   * caller's, for `CreateTicket` to bind to its opening.
   */
  private static ownerOf(
    ticketId: string | undefined,
    context: CallerContext,
  ): { purpose: ProtoStoragePurpose; ownerId: string } {
    return ticketId
      ? {
          purpose: ProtoStoragePurpose.STORAGE_PURPOSE_TICKET_ATTACHMENT,
          ownerId: ticketId,
        }
      : {
          purpose: ProtoStoragePurpose.STORAGE_PURPOSE_TICKET_OPENING,
          ownerId: requireActor(context),
        };
  }

  /**
   * The ticket and the MESSAGE both go into the path, so an attachment's
   * location says which conversation turn it belongs to without a lookup.
   */
  async presignAttachment(
    input: {
      /**
       * Absent before the ticket exists: the file is presigned for the
       * ticket's opening, owned by the caller.
       */
      ticketId?: string;
      /** Absent before the message exists. */
      messageId?: string;
      contentType: string;
      sizeBytes: number;
      fileName: string;
    },
    context: CallerContext,
  ): Promise<PresignedUpload> {
    const response = await firstValueFrom(
      this.storageService
        .presignUpload(
          {
            ...StorageReferenceService.ownerOf(input.ticketId, context),
            // Empty, not omitted: the field is a plain `string` on the wire, so
            // an absent message and an empty one are the same bytes either way.
            // storage-service reads empty as "no segment".
            secondaryOwnerId: input.messageId ?? '',
            contentType: input.contentType,
            sizeBytes: input.sizeBytes,
            originalFileName: input.fileName,
          },
          packRequestContext(context),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );

    return {
      uploadUrl: response.uploadUrl,
      uploadMethod: uploadMethodOf(response.uploadMethod),
      uploadHeaders: response.uploadHeaders,
      objectPath: response.objectPath,
      expiresAt: requireProtoTimestamp(response.expiresAt, 'expiresAt'),
    };
  }

  /**
   * `presignAttachment`'s twin: storage-service fetches the bytes from
   * `sourceUrl` itself and lands them under the same `pending/` path a
   * presigned upload would use, so the returned path goes to `createMessage`
   * like any other.
   *
   * **`INGEST_DEADLINE_MS`, not `GRPC_DEADLINE_MS`.** This call streams up to
   * `MAX_ATTACHMENT_BYTES` from a third party; the standard five seconds would
   * fail it while storage-service kept writing, leaving an object this caller
   * had already reported as not accepted. storage-service's own socket timeout
   * sits inside this deadline, so the inner hop fails cleanly first.
   *
   * No secondary owner: there is never a message yet on this path.
   *
   * @throws RpcException from {@link StorageReferenceService.asIngestError}.
   */
  async ingestAttachment(
    input: {
      /** Absent for a mail that opens a ticket: owned by the routed sender. */
      ticketId?: string;
      contentType: string;
      sizeBytes: number;
      fileName: string;
      sourceUrl: string;
      /** The tenant's own per-file ceiling; storage cuts the stream at it. */
      maxBytes: number;
    },
    context: CallerContext,
  ): Promise<{ objectPath: string }> {
    try {
      const response = await firstValueFrom(
        this.storageService
          .ingestFromUrl(
            {
              ...StorageReferenceService.ownerOf(input.ticketId, context),
              secondaryOwnerId: '',
              contentType: input.contentType,
              sizeBytes: input.sizeBytes,
              originalFileName: input.fileName,
              sourceUrl: input.sourceUrl,
              maxBytes: input.maxBytes,
            },
            packRequestContext(context),
          )
          .pipe(timeout(INGEST_DEADLINE_MS)),
      );

      return { objectPath: response.objectPath };
    } catch (error) {
      throw StorageReferenceService.asIngestError(error);
    }
  }

  /**
   * The analytics export's upload slot.
   *
   * A BACKGROUND job has no caller context: it runs from a queue, on behalf of
   * a request that finished minutes ago. So the tenant is passed explicitly and
   * a synthetic context is built here rather than threading a stale one through
   * BullMQ — a serialized `CallerContext` sitting in Redis is an identity with
   * no expiry, which is a worse thing to have than a slightly awkward signature.
   */
  async presignExport(
    exportId: string,
    sizeBytes: number,
    organizationId: string,
  ): Promise<PresignedUpload> {
    const response = await firstValueFrom(
      this.storageService
        .presignUpload(
          {
            purpose: ProtoStoragePurpose.STORAGE_PURPOSE_EXPORT,
            ownerId: exportId,
            // An export has one owner. `EXPORT`'s policy sets
            // `requiresSecondaryOwner: false`, so storage-service ignores this
            // — sent as an empty string because proto3 has no absent scalar.
            secondaryOwnerId: '',
            contentType: 'text/csv',
            sizeBytes,
            originalFileName: `analytics-${exportId}.csv`,
          },
          packRequestContext(systemContext(organizationId)),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );

    return {
      uploadUrl: response.uploadUrl,
      uploadMethod: uploadMethodOf(response.uploadMethod),
      uploadHeaders: response.uploadHeaders,
      objectPath: response.objectPath,
      expiresAt: requireProtoTimestamp(response.expiresAt, 'expiresAt'),
    };
  }

  /** The confirm half of the same background upload. */
  async confirmExportUpload(
    objectPath: string,
    organizationId: string,
  ): Promise<void> {
    await firstValueFrom(
      this.storageService
        .confirmUpload(
          {
            objectPath,
            expectedPurposes: [ProtoStoragePurpose.STORAGE_PURPOSE_EXPORT],
          },
          packRequestContext(systemContext(organizationId)),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );
  }

  /**
   * A short-lived download URL for a finished export.
   *
   * **A signed URL to a file containing a tenant's full ticket history is a
   * credential**, so it is minted per request and expires in
   * minutes rather than being stored on the row. Storing it would turn a
   * database read into a durable secret.
   */
  async resolveExportUrl(
    objectPath: string,
    organizationId: string,
  ): Promise<string | null> {
    // The single-path read: checked, so a gone file is no link at all.
    const resolved = await this.resolveReadUrl(
      objectPath,
      systemContext(organizationId),
    );

    return resolved?.url ?? null;
  }

  /**
   * Deletes abandoned uploads under `pending/` older than `olderThanSeconds`,
   * across tenants (storage-service refuses an age inside the confirm
   * window). Run by `TICKET_HOURLY`: this service owns both producers,
   * message attachments and opening files.
   *
   * @returns how many were deleted.
   */
  async sweepPendingUploads(olderThanSeconds: number): Promise<number> {
    const response = await firstValueFrom(
      this.storageService
        .sweepPendingUploads({ olderThanSeconds })
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );

    return response.deleted;
  }

  /**
   * Deletes committed ticket attachments of one tenant, and says which are
   * gone (deleted, or not there to delete). Synchronous, unlike
   * {@link emitSuperseded}: for a caller that forgets a file only once it is
   * known gone.
   *
   * @returns the paths now gone; any path not in it failed and is still there
   */
  async deleteObjects(
    objectPaths: string[],
    context: CallerContext,
  ): Promise<Set<string>> {
    const { results } = await firstValueFrom(
      this.storageService
        .deleteObjects({ objectPaths }, packRequestContext(context))
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );
    return new Set(
      results
        .filter(
          (result) =>
            result.outcome ===
              DeleteObjectOutcome.DELETE_OBJECT_OUTCOME_DELETED ||
            result.outcome ===
              DeleteObjectOutcome.DELETE_OBJECT_OUTCOME_ALREADY_GONE,
        )
        .map((result) => result.objectPath),
    );
  }

  async confirmUpload(
    objectPath: string,
    context: CallerContext,
  ): Promise<{ objectPath: string; sizeBytes: number; contentType: string }> {
    const response = await firstValueFrom(
      this.storageService
        .confirmUpload(
          {
            objectPath,
            // A message's file or an opening's; never an avatar, a document
            // or another purpose's upload handed in as an attachment.
            expectedPurposes: [
              ProtoStoragePurpose.STORAGE_PURPOSE_TICKET_ATTACHMENT,
              ProtoStoragePurpose.STORAGE_PURPOSE_TICKET_OPENING,
            ],
          },
          packRequestContext(context),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );

    return {
      // **The path storage-service RETURNED, not the one we sent**
      // A confirmed attachment moves out of `pending/`, so the presign
      // path is where the object no longer is — and a row built from it would
      // point at exactly what the hourly pending sweep is about to delete.
      objectPath: response.objectPath,
      sizeBytes: response.sizeBytes,
      contentType: response.contentType,
    };
  }

  /**
   * The bytes of one object.
   *
   * **New here, and it is the first byte path this service has had.** Everything
   * above hands out signed URLs: presign to upload, `resolveReadUrls` so a
   * browser can download. Attachments in the AI path need the bytes in-process,
   * because they travel inline in `ChatRequest`/`DraftRequest` — rag-service
   * has no storage client and giving it one would add a peer, a credential and
   * a failure mode to the query path.
   *
   * Reassembled rather than passed through as a stream, for the same reason
   * ingestion-service reassembles: the consumer needs the whole buffer to put
   * it in a protobuf field, so streaming past this point would buy nothing and
   * cost the caller a shape it cannot use.
   *
   * **Throws rather than returning empty.** One unreadable attachment must not
   * silently become an answer about the other four — the caller decides whether
   * to skip it, and it can only decide if it is told.
   */
  downloadObject(objectPath: string, context: CallerContext): Promise<Buffer> {
    return downloadStorageObject(this.storageService, objectPath, context);
  }

  /** One object's read URL and its advertised expiry; see `resolveReadUrl`. */
  resolveReadUrl(
    objectPath: string,
    context: CallerContext,
  ): Promise<{ url: string; expiresAt: Date } | null> {
    return resolveReadUrl(this.storageService, objectPath, context);
  }

  /**
   * Batched, and NEVER fatal.
   *
   * A signing failure here would take down a whole message thread because one
   * attachment could not be resolved. An unresolved path simply has no entry in
   * the map and the mapper renders null: a missing download link, which is a
   * far better outcome than a 500 on a conversation.
   */
  resolveReadUrls(
    objectPaths: string[],
    context: CallerContext,
  ): Promise<Record<string, string>> {
    return resolveReadUrls(this.storageService, objectPaths, context);
  }

  /**
   * Fire-and-forget, exactly like `AuditPublisher`.
   *
   * A delete that fails must never roll back or block the attachment removal
   * the user actually asked for. The worst case is an orphaned object, which costs
   * storage; the alternative costs the user their action.
   */
  emitSuperseded(objectPath: string, reason: SupersededReason): void {
    emitObjectSuperseded(this.nats, this.logger, objectPath, reason);
  }

  /**
   * An ingest failure, with the source's verdict kept.
   *
   * Wider than `storageClientError` (nest-common) on purpose: for an
   * ingest, `FAILED_PRECONDITION` (the source answered 404, redirected too often,
   * or was larger than the tenant allows) and `DEADLINE_EXCEEDED` (the source
   * stalled, or this call's own deadline passed) describe the SOURCE, not
   * storage-service's health, and the caller logs them as the reason a named
   * file was dropped. Everything else is still storage being unwell.
   */
  static asIngestError(error: unknown): RpcException {
    if (error instanceof TimeoutError) {
      return new RpcException({
        code: status.DEADLINE_EXCEEDED,
        message: `Ingest did not finish within ${INGEST_DEADLINE_MS} ms`,
      });
    }

    const code = grpcStatusCodeOf(error);
    if (
      code === status.FAILED_PRECONDITION ||
      code === status.DEADLINE_EXCEEDED
    ) {
      // `details`, not the message, which prefixes them with "<code> <NAME>: ".
      return new RpcException({
        code,
        message: formatErrorMsg(
          (error as { details?: string }).details ?? error,
        ),
      });
    }

    return storageClientError(error);
  }
}
