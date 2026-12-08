/**
 * @file One object's signed read URL, for the services that hand a download to a client.
 */

import { Logger } from '@nestjs/common';
import type { CallerContext } from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { firstValueFrom, timeout } from 'rxjs';
import { GRPC_DEADLINE_MS } from './constants';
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
          { objectPaths: [objectPath] },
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
