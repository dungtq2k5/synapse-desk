import { Inject, Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import type { StoragePurpose } from '@synapsedesk/contracts';
import Redis from 'ioredis';
import { ShutdownCoordinator } from '@synapsedesk/nest-common';

export const STORAGE_REDIS = Symbol('STORAGE_REDIS');

/**
 * What was authorized, and for whom.
 *
 * Recorded at presign, checked again at confirm. This record is the ENTIRE
 * reason confirm is an authorization check rather than a formality: without it,
 * "does an object exist at this path" is all confirm could ask, and a caller
 * could confirm a path from somebody else's session. Guessing a uuid is
 * unlikely, but guessing is not the only way a stray path shows up — a client
 * bug, a replayed request, a path copy-pasted out of dev tools.
 */
export type PendingUpload = {
  objectPath: string;
  /**
   * Where this object moves to on a successful confirm.
   *
   * **Decided at presign, not derived at confirm.** Both paths come out of
   * `buildObjectPath`, so the two shapes are chosen in one place; computing the
   * committed path at confirm would mean string surgery on a path built
   * somewhere else, and the two would drift the first time either shape
   * changed.
   *
   * Equal to `objectPath` for every purpose that does not segregate — only
   * ticket attachments and a ticket's opening files do, because they are the
   * only ones a user can abandon before anything references them.
   */
  committedPath: string;
  organizationId: string;
  /**
   * The caller who was authorized to write here, and the only one who may
   * confirm it. `null` for a background job's export upload, which only a
   * job may confirm.
   */
  actorId: string | null;
  /** What the object was uploaded for; a confirm may require it. */
  purpose: StoragePurpose;
  contentType: string;
  sizeBytes: number;
  originalFileName: string;
};

/**
 * Redis, not Postgres.
 *
 * Two reasons, and both are about this record having no value once the upload
 * window closes. Redis's TTL *is* the cleanup mechanism, so there is no pruning
 * job to write and none to forget; and `storage-service` has no other business
 * data, so a Postgres tier for a few-minutes-lived session record would be
 * provisioning a whole database for what is architecturally a cache entry.
 */
@Injectable()
export class PendingUploadStore {
  private readonly logger = new Logger(PendingUploadStore.name);

  constructor(
    @Inject(STORAGE_REDIS) private readonly redis: Redis,
    coordinator: ShutdownCoordinator,
  ) {
    // Closed with the stores, last (`ShutdownCoordinator`).
    coordinator.register('stores', 'storage redis', () =>
      this.redis.disconnect(),
    );
  }

  /**
   * Keyed by objectPath, which is unique by construction (it ends in a fresh
   * uuid), so two concurrent presigns cannot collide.
   */
  async put(pending: PendingUpload, ttlSeconds: number): Promise<void> {
    await this.redis.set(
      this.key(pending.objectPath),
      JSON.stringify(pending),
      'EX',
      ttlSeconds,
    );
  }

  async get(objectPath: string): Promise<PendingUpload | null> {
    const raw = await this.redis.get(this.key(objectPath));
    if (!raw) return null;

    // Only `put` writes these, so a value that isn't a record is our bug or
    // Redis corruption: refused, logged, never read as absent (which would
    // tell the uploader the upload does not exist).
    let record: unknown;
    try {
      record = JSON.parse(raw);
    } catch {
      record = undefined;
    }
    if (
      typeof record !== 'object' ||
      record === null ||
      (record as { objectPath?: unknown }).objectPath !== objectPath
    ) {
      this.logger.error(
        `The pending upload record ${this.key(objectPath)} is unreadable`,
      );
      throw new RpcException({
        code: status.INTERNAL,
        message: `The pending upload record ${this.key(objectPath)} is unreadable`,
      });
    }

    return record as PendingUpload;
  }

  /**
   * Consume — confirm is NOT idempotent, by design.
   *
   * A second confirm of the same path is suspicious rather than a retry to
   * shrug off: the legitimate client already has its success response from the
   * first call. Deleting on consume is what makes the second one fail.
   */
  async consume(objectPath: string): Promise<void> {
    await this.redis.del(this.key(objectPath));
  }

  private key(objectPath: string): string {
    return `storage:pending:${objectPath}`;
  }
}
