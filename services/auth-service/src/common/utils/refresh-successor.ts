import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

/** HKDF's `info`: what the derived key is for, so it is good for nothing else. */
const INFO = 'synapsedesk refresh-token successor v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/**
 * The key a successor is sealed under: HKDF-SHA256 over the presented (old)
 * refresh token, salted with the rotated row's id. The server never keeps the
 * old token in clear, so a database copy alone can't open a sealed successor.
 */
function keyFor(presentedToken: string, rotatedRowId: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', presentedToken, rotatedRowId, INFO, 32),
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
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(
    'aes-256-gcm',
    keyFor(presentedToken, rotatedRowId),
    nonce,
  );
  const ciphertext = Buffer.concat([
    cipher.update(successorToken, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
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
  if (bytes.length <= NONCE_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      keyFor(presentedToken, rotatedRowId),
      bytes.subarray(0, NONCE_BYTES),
    );
    decipher.setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
    return Buffer.concat([
      decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}
