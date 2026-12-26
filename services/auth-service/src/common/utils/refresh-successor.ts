import { hkdfSync } from 'node:crypto';
import { AES_IV_BYTES, AES_KEY_BYTES } from '../configs/app.config';
import { AES_AUTH_TAG_BYTES, openText, sealText } from './aes-gcm';

/** HKDF's `info`: what the derived key is for, so it is good for nothing else. */
const INFO = 'synapsedesk refresh-token successor v1';

/**
 * The key a successor is sealed under: HKDF-SHA256 over the presented (old)
 * refresh token, salted with the rotated row's id. The server never keeps the
 * old token in clear, so a database copy alone can't open a sealed successor.
 */
function keyFor(presentedToken: string, rotatedRowId: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', presentedToken, rotatedRowId, INFO, AES_KEY_BYTES),
  );
}

/**
 * Seals the successor refresh token for the row it was rotated from, as
 * nonce, tag and AES-256-GCM ciphertext in one buffer.
 *
 * @example sealSuccessor(next, presented, row.id) // <Buffer …> (12 + 16 + n bytes)
 */
export function sealSuccessor(
  successorToken: string,
  presentedToken: string,
  rotatedRowId: string,
): Buffer {
  const { iv, authTag, ciphertext } = sealText(
    successorToken,
    keyFor(presentedToken, rotatedRowId),
  );
  return Buffer.concat([iv, authTag, ciphertext]);
}

/**
 * Opens a sealed successor with the token presented now; null when it can't:
 * a different token, another row's seal, or tampered bytes all fail GCM's tag
 * check, and a caller treats that as a replay, never as a crash.
 *
 * @example openSuccessor(sealed, presented, row.id) // 'kT3…' or null
 */
export function openSuccessor(
  sealed: Uint8Array,
  presentedToken: string,
  rotatedRowId: string,
): string | null {
  const bytes = Buffer.from(sealed);
  const textAt = AES_IV_BYTES + AES_AUTH_TAG_BYTES;
  if (bytes.length <= textAt) return null;
  try {
    return openText(
      {
        iv: bytes.subarray(0, AES_IV_BYTES),
        authTag: bytes.subarray(AES_IV_BYTES, textAt),
        ciphertext: bytes.subarray(textAt),
      },
      keyFor(presentedToken, rotatedRowId),
    );
  } catch {
    return null;
  }
}
