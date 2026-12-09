/** @file The one content hash the services write: SHA-256, as hex. */

import { createHash } from 'node:crypto';

/**
 * SHA-256 of a string or bytes, as lowercase hex.
 *
 * @example sha256Hex('abc') // 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
 */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}
