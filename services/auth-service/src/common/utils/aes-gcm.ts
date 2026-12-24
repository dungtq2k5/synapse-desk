import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AES_ALGORITHM, AES_IV_BYTES } from '../configs/app.config';

/** What AES-256-GCM makes of a text; opening it needs all three parts. */
export type Sealed = { iv: Buffer; authTag: Buffer; ciphertext: Buffer };

/** The length of `authTag`, GCM's own default. */
export const AES_AUTH_TAG_BYTES = 16;

/** Encrypts `plaintext` under a 32-byte key, with a fresh IV each time. */
export function sealText(plaintext: string, key: Buffer): Sealed {
  const iv = randomBytes(AES_IV_BYTES);
  const cipher = createCipheriv(AES_ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);

  return { iv, authTag: cipher.getAuthTag(), ciphertext };
}

/** Decrypts what {@link sealText} made. @throws Error for another key, or tampered parts. */
export function openText(sealed: Sealed, key: Buffer): string {
  const decipher = createDecipheriv(AES_ALGORITHM, key, sealed.iv, {
    // Without it Node accepts a shorter tag, which is easier to forge.
    authTagLength: AES_AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(sealed.authTag);

  return Buffer.concat([
    decipher.update(sealed.ciphertext),
    decipher.final(),
  ]).toString('utf8');
}
