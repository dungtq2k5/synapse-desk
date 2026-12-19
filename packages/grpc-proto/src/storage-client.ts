/**
 * @file The storage-service calls every service client makes the same way:
 * signed read URLs and a stored object's bytes.
 */

import { Logger } from '@nestjs/common';
import type { CallerContext } from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  defaultIfEmpty,
  firstValueFrom,
  lastValueFrom,
  tap,
  timeout,
} from 'rxjs';
import { GRPC_DEADLINE_MS, STORAGE_DOWNLOAD_DEADLINE_MS } from './constants';
import type {
  GetSignedReadUrlsResponse,
  StorageServiceClient,
} from './generated/synapsedesk/storage/storage';
import { requireProtoTimestamp } from './mappers';
import { packRequestContext } from './metadata';

const logger = new Logger('StorageReadUrl');

/**
 * One object's read URL and when storage advertises it to expire, or null when
 * the object is gone or could not be signed (logged).
 *
 * The expiry is storage's, already a little before the URL stops working, so a
 * caller passes it on as it is. A response without one throws.
 *
 * @example await resolveReadUrl(storage, document.fileUrl, context) // { url, expiresAt } | null
 */
export async function resolveReadUrl(
  storage: StorageServiceClient,
  objectPath: string,
  context: CallerContext,
): Promise<{ url: string; expiresAt: Date } | null> {
  let response: GetSignedReadUrlsResponse;
  try {
    response = await firstValueFrom(
      storage
        .getSignedReadUrls(
          // A download: checked, so a gone file is `null`, not a dead link.
          { objectPaths: [objectPath], requireExisting: true },
          packRequestContext(context),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );
  } catch (error) {
    logger.error(`Could not resolve a read URL: ${formatErrorMsg(error)}`);
    return null;
  }

  const url = response.urlsByPath?.[objectPath];

  return url
    ? { url, expiresAt: requireProtoTimestamp(response.expiresAt, 'expiresAt') }
    : null;
}

/**
 * Read URLs for a batch of paths, and never fatal: a path storage couldn't
 * sign is simply absent from the map, and a failed call answers an empty one
 * (logged). The caller renders a missing link, which beats failing a whole
 * thread or list over one file.
 *
 * @example await resolveReadUrls(storage, [avatarPath], context) // { [avatarPath]: 'https://…' }
 */
export async function resolveReadUrls(
  storage: StorageServiceClient,
  objectPaths: string[],
  context: CallerContext,
): Promise<Record<string, string>> {
  const paths = objectPaths.filter(Boolean);
  if (paths.length === 0) return {};

  try {
    const response = await firstValueFrom(
      storage
        // Unchecked: a page of avatars shouldn't wait on the bucket.
        .getSignedReadUrls(
          { objectPaths: paths, requireExisting: false },
          packRequestContext(context),
        )
        .pipe(timeout(GRPC_DEADLINE_MS)),
    );
    return response.urlsByPath ?? {};
  } catch (error) {
    logger.error(`Could not resolve read URLs: ${formatErrorMsg(error)}`);
    return {};
  }
}

/**
 * A stored object's bytes, reassembled from storage-service's stream.
 *
 * An empty read is a MISSING object, not an empty file (confirm refuses
 * zero-byte uploads), so it throws NOT_FOUND naming the path rather than
 * handing a parser or a prompt nothing.
 *
 * @example await downloadStorageObject(storage, row.fileUrl, systemContext(orgId))
 */
export async function downloadStorageObject(
  storage: StorageServiceClient,
  objectPath: string,
  context: CallerContext,
): Promise<Buffer> {
  const chunks: Buffer[] = [];

  await lastValueFrom(
    storage.downloadObject({ objectPath }, packRequestContext(context)).pipe(
      timeout(STORAGE_DOWNLOAD_DEADLINE_MS),
      tap((chunk) => {
        if (chunk.data?.length) chunks.push(Buffer.from(chunk.data));
      }),
      defaultIfEmpty({ data: new Uint8Array() }),
    ),
  );

  const bytes = Buffer.concat(chunks);
  if (bytes.length === 0) {
    throw new RpcException({
      code: status.NOT_FOUND,
      message: `Storage returned no bytes for '${objectPath}'`,
    });
  }

  return bytes;
}
