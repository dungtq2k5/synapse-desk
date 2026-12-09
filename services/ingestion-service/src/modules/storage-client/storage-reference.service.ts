import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ClientGrpc, ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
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
} from '@synapsedesk/grpc-proto';
import { SupersededReason, systemContext } from '@synapsedesk/contracts';
import { NATS_CLIENT, emitObjectSuperseded } from '@synapsedesk/nest-common';

/**
 * ingestion-service's view of storage — presign, confirm, resolve, and the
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
   * The DOCUMENT purpose — reserved in `PURPOSE_POLICY` since storage-service
   * was built, and given its first caller here.
   *
   * `documentId` is a per-upload nonce, not an existing row's id and not the id
   * the row will get — the `documents` row is created at confirm and mints its
   * own. What ties an object to the request that authorized it is storage's
   * `PendingUpload` record, which confirm consumes; the path is not an
   * authorization input anywhere.
   */
  async presignDocument(
    input: {
      documentId: string;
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
            purpose: ProtoStoragePurpose.STORAGE_PURPOSE_DOCUMENT,
            ownerId: input.documentId,
            secondaryOwnerId: '',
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

  async confirmUpload(
    objectPath: string,
    context: CallerContext,
  ): Promise<{ sizeBytes: number; contentType: string }> {
    const response = await firstValueFrom(
      this.storageService
        .confirmUpload(
          {
            objectPath,
            expectedPurposes: [ProtoStoragePurpose.STORAGE_PURPOSE_DOCUMENT],
          },
          packRequestContext(context),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );

    return {
      sizeBytes: response.sizeBytes,
      contentType: response.contentType,
    };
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
   * A signing failure here would take down a whole document list because one
   * file could not be resolved. An unresolved path simply has no entry in the
   * map: a missing download link, which is a far better outcome than a 500 on
   * the knowledge-base page.
   */
  resolveReadUrls(
    objectPaths: string[],
    context: CallerContext,
  ): Promise<Record<string, string>> {
    return resolveReadUrls(this.storageService, objectPaths, context);
  }

  /**
   * The document's BYTES, for the ingestion worker.
   *
   * A signed URL would be the wrong tool: those exist so a browser can reach
   * Storage without our credentials, and the worker runs inside the trust
   * boundary. Minting a public, time-limited, unauthenticated link so that one
   * of our own services can read a file it already owns is more moving parts
   * and a wider blast radius than asking for it.
   *
   * The stream is reassembled here rather than passed through, because every
   * parser downstream needs the whole buffer anyway — a PDF cannot be parsed
   * incrementally, so streaming past this point would buy nothing and cost the
   * callers a shape they cannot use.
   */
  downloadObject(objectPath: string, organizationId: string): Promise<Buffer> {
    // A SYSTEM context: the worker acts for the tenant, not for the person who
    // uploaded the file hours ago. storage-service still checks the tenant
    // against the path, which is the boundary it owns.
    return downloadStorageObject(
      this.storageService,
      objectPath,
      systemContext(organizationId),
    );
  }

  /**
   * Announces that an object is no longer referenced, so storage can delete it.
   *
   * Fire-and-forget, exactly like `AuditPublisher` — never awaited, never
   * throws. A lost event leaks one object and nothing else; the caller's write
   * has already committed either way.
   *
   * @param objectPath the OLD path being replaced or removed, never the new one
   */
  emitSuperseded(objectPath: string, reason: SupersededReason): void {
    emitObjectSuperseded(this.nats, this.logger, objectPath, reason);
  }
}
