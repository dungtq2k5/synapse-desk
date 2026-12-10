/** @file Email normalization and the parts an address is read apart into. */

import { isPlainAddress, normalizeEmail } from '@synapsedesk/contracts';

/** Declared in contracts so the web and the app share it; re-exported for Node callers. */
export { normalizeEmail };

/**
 * The part after the `@`, or `null` for anything that is not a plain address
 * ({@link isPlainAddress}): no `@`, more than one, or a double quote.
 *
 * **The domain decides tenants** (sign-up, the inbound sender, the allowlist),
 * so an address whose quoted local part holds another `@` is refused here
 * rather than split: `"x@acme.com@"@evil.example` is evil.example's mailbox.
 */
export function extractEmailDomain(email: string): string | null {
  if (!isPlainAddress(email)) return null;

  const domain = email.slice(email.lastIndexOf('@') + 1);
  return domain || null;
}

/**
 * The part before the `@` — the stand-in for a display name nobody supplied.
 *
 * `users.full_name` is NOT NULL, and two paths reach it with no name to write:
 * Google sign-in when the provider withholds one, and inbound email from a
 * sender whose `From` carried no display name. Both had spelled this
 * `email.split('@')[0]` inline, which is the shape that quietly returns the
 * WHOLE string for a malformed address — so a value that is not an address at
 * all becomes somebody's name rather than being caught.
 *
 * Returns `null` for anything without a usable local part, or that is not a
 * plain address, mirroring
 * {@link extractEmailDomain}'s shape — the two are siblings and a caller that
 * has both in view should not have to remember which one can surprise it. Both
 * call sites end in `?? email`, because the column still has to be filled.
 */
export function extractEmailLocalPart(email: string): string | null {
  if (!isPlainAddress(email)) return null;

  const local = email.slice(0, email.lastIndexOf('@'));
  return local || null;
}

/**
 * The bare address out of a `From` header — `"Support" <a@b>` becomes `a@b`.
 *
 * One of the family with {@link extractEmailDomain} and
 * {@link extractEmailLocalPart}: pull one part out of an address a human typed.
 *
 * **Lower-cased, because comparison is the point.** A display name is
 * decoration the sender controls, so a guard comparing whole headers would miss
 * `"SynapseDesk Support" <support@…>` and fail OPEN into the self-loop it
 * exists to stop.
 *
 * Unanchored deliberately: a `From` may carry a comment or an encoded word
 * before the angle brackets, and the first bracketed run is the address in
 * every form of the header that reaches us.
 */
export function extractEmailAddress(value: string): string {
  const angled = /<([^>]+)>/.exec(value); // NOSONAR

  return normalizeEmail(angled?.[1] ?? value);
}
