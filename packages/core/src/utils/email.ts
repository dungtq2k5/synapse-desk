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
 * The one address in a `From` header, lower-cased, or `null` when the header
 * does not name exactly one plain address.
 *
 * **The sender is who the mail is attributed to**, so nothing the sender
 * controls may stand in for it. Quoted strings (a display name, with its
 * backslash escapes) and parenthesized comments (nested) are removed first,
 * because either can hold a bracketed address that is not the mailbox:
 * `"Victim <victim@acme.com>" <attacker@evil.example>` and
 * `Real <attacker@evil.example> (x <victim@acme.com>)`. Then exactly one
 * `<…>` run is the address, or with none the remaining text is; more than
 * one run, or a `,` or `;` (an address list or a group), names no single
 * sender. What remains must be a plain address ({@link isPlainAddress}) with
 * no whitespace; the inbound path then holds it to `@PublishedEmail()`.
 *
 * **Lower-cased, because comparison is the point**: the self-loop guard
 * compares two of these.
 *
 * @example extractEmailAddress('"Support" <A@B.example>') // 'a@b.example'
 * @example extractEmailAddress('a@b.example, c@d.example') // null
 */
export function extractEmailAddress(header: string): string | null {
  let rest = header.replace(/"(?:\\.|[^"\\])*"/g, ' ');
  // Innermost comment first, until none is left: comments nest.
  for (let before = ''; before !== rest;) {
    before = rest;
    rest = rest.replace(/\([^()]*\)/g, ' ');
  }
  if (/[,;"()]/.test(rest)) return null;

  const runs = [...rest.matchAll(/<([^<>]*)>/g)];
  if (runs.length > 1) return null;
  const candidate = (runs.length === 1 ? runs[0][1] : rest).trim();
  if (/[\s<>]/.test(candidate) || !isPlainAddress(candidate)) return null;

  const address = normalizeEmail(candidate);
  const at = address.indexOf('@');
  return at > 0 && at < address.length - 1 ? address : null;
}
