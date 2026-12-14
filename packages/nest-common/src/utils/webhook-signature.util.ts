/**
 * Constant-time comparison for signatures and digests.
 *
 * **Here rather than in a service**, so every service that checks a digest
 * uses the one implementation a shared package can give it.
 *
 * **The alternative was writing a second one**, and that is the failure this
 * placement exists to avoid: a re-implemented constant-time compare is
 * reliably a non-constant-time compare, because the obvious spelling — `===`,
 * or `Buffer.compare` on unequal lengths — is the wrong one and looks right.
 */

import { timingSafeEqual } from 'node:crypto';

/**
 * Constant-time comparison of two hex digests.
 *
 * A plain `===` leaks how many leading characters matched via its exit time.
 * That is a weak channel, but free to close.
 *
 * **Length inequality is answered before `timingSafeEqual`**, which throws on
 * mismatched buffers rather than returning false — so the guard is required for
 * correctness, not only for speed. An empty digest is refused too: two empty
 * buffers compare equal, and "no signature" must never verify.
 */
export function safeCompareHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length !== right.length || left.length === 0) return false;

  return timingSafeEqual(left, right);
}
