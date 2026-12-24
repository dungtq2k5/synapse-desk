/** @file What every service does the same way when it hands storage a file back. */

import type { Logger } from '@nestjs/common';
import { RpcException, type ClientProxy } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  isStorageObjectPath,
  STORAGE_PATTERNS,
  type ObjectSupersededEvent,
  type SupersededReason,
} from '@synapsedesk/contracts';
import { withHttpStatus } from '@synapsedesk/core';
import {
  formatErrorMsg,
  grpcDetailsOf,
  grpcStatusCodeOf,
} from './format-error';

/**
 * Tells storage-service an object is no longer referenced, fire-and-forget.
 *
 * Anything that isn't one of our paths stops here: this is the last point
 * before a stored value becomes a `bucket.file(...).delete()`, so a value that
 * entered the column from elsewhere (an external URL) must not reach it.
 * Logged and dropped rather than thrown, because the caller's write has already
 * committed and this is cleanup.
 *
 * @example emitObjectSuperseded(nats, logger, old.avatarUrl, SupersededReason.REPLACED);
 */
export function emitObjectSuperseded(
  nats: ClientProxy,
  logger: Pick<Logger, 'error'>,
  objectPath: string | null | undefined,
  reason: SupersededReason,
): void {
  if (!objectPath) return;

  if (!isStorageObjectPath(objectPath)) {
    logger.error(
      `Refusing to supersede '${objectPath}': not a storage object path`,
    );
    return;
  }

  const event: ObjectSupersededEvent = { objectPath, reason };

  // `.subscribe()` is mandatory: `emit()` returns a COLD observable and nothing
  // is published until something subscribes.
  nats.emit(STORAGE_PATTERNS.objectSuperseded, event).subscribe({
    error: (error: unknown) =>
      logger.error(
        `Failed to publish supersede for '${objectPath}': ${formatErrorMsg(error)}`,
      ),
  });
}

/**
 * A storage failure as the caller can act on it: INVALID_ARGUMENT, NOT_FOUND
 * and FAILED_PRECONDITION (an upload presigned and never sent) are the
 * caller's and pass through; anything else is storage-service being unwell, a
 * 503.
 *
 * @example throw storageClientError(error);
 */
export function storageClientError(error: unknown): RpcException {
  const code = grpcStatusCodeOf(error);

  if (
    code === status.INVALID_ARGUMENT ||
    code === status.NOT_FOUND ||
    code === status.FAILED_PRECONDITION
  ) {
    // `details`, storage's own words: a gRPC error's `message` prefixes them
    // with "<code> <NAME>: ", which a person would then read.
    return new RpcException({
      code,
      message: formatErrorMsg(
        grpcDetailsOf(error) ?? 'File storage refused the request',
      ),
    });
  }

  return new RpcException({
    code: status.UNAVAILABLE,
    message: withHttpStatus(503, 'File storage is currently unavailable'),
  });
}
