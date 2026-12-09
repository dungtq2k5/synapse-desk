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
  type PresignedUpload,
  uploadMethodOf,
  resolveReadUrls,
} from '@synapsedesk/grpc-proto';
import { SupersededReason } from '@synapsedesk/contracts';
import { NATS_CLIENT, emitObjectSuperseded } from '@synapsedesk/nest-common';

/**
 * auth-service's view of storage — presign, confirm, resolve, and the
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

  async presignAvatar(
    input: { contentType: string; sizeBytes: number; fileName: string },
    context: CallerContext,
  ): Promise<PresignedUpload> {
    const response = await firstValueFrom(
      this.storageService
        .presignUpload(
          {
            purpose: ProtoStoragePurpose.STORAGE_PURPOSE_AVATAR,
            ownerId: context.sub ?? '',
            contentType: input.contentType,
            sizeBytes: input.sizeBytes,
            originalFileName: input.fileName,
            secondaryOwnerId: '',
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

  async confirmAvatar(
    objectPath: string,
    context: CallerContext,
  ): Promise<void> {
    await firstValueFrom(
      this.storageService
        .confirmUpload(
          {
            objectPath,
            expectedPurposes: [ProtoStoragePurpose.STORAGE_PURPOSE_AVATAR],
          },
          packRequestContext(context),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );
  }

  /**
   * Batched, and NEVER fatal.
   *
   * A signing failure here would take down `GET /users` — a whole page of
   * people — because one avatar could not be resolved. An unresolved path
   * simply has no entry in the map, and the mapper renders null: a missing
   * picture, which is a far better outcome than a 500 on a user list.
   */
  resolveReadUrls(
    objectPaths: string[],
    context: CallerContext,
  ): Promise<Record<string, string>> {
    return resolveReadUrls(this.storageService, objectPaths, context);
  }

  /**
   * Resolve for a caller we know only by their row, not by a CallerContext.
   *
   * Three paths need this: `getCurrentUser`, which the gateway calls DURING
   * token verification — before a context exists to unpack — and the two
   * session-issuing paths, which run pre-authentication and carry only a
   * `RequestOrigin`. In all three the user row has already been loaded and is
   * itself the authority on the tenant, and the only avatar being resolved is
   * that user's own.
   *
   * Storage cares about exactly one field, so the rest of the context is inert
   * filler; keeping the synthesis here rather than at three call sites means
   * there is one place to change if that ever stops being true.
   *
   * A null tenant returns `{}` WITHOUT a round trip. Super Admins have no
   * organization, and `getSignedReadUrls` answers a null tenant with
   * FAILED_PRECONDITION — so asking would be a guaranteed failure, swallowed
   * into the same empty map this returns immediately.
   */
  resolveOwnReadUrls(
    objectPaths: string[],
    organizationId: string | null,
    userId: string,
  ): Promise<Record<string, string>> {
    if (!organizationId) return Promise.resolve({});

    return this.resolveReadUrls(objectPaths, {
      ip: '',
      userAgent: '',
      sub: userId,
      organizationId,
      isSuperAdmin: false,
      departmentIds: [],
      permissionCodes: [],
      isEmailVerified: true,
    });
  }

  /**
   * Fire-and-forget, exactly like `AuditPublisher`.
   *
   * A delete that fails must never roll back or block the avatar change the
   * user actually asked for. The worst case is an orphaned object, which costs
   * storage; the alternative costs the user their action.
   */
  emitSuperseded(objectPath: string, reason: SupersededReason): void {
    emitObjectSuperseded(this.nats, this.logger, objectPath, reason);
  }
}
