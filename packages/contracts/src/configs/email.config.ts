/** @file What servers and clients alike do to an email address. */

/**
 * The single normalization applied to every address before it is stored or
 * compared (RDM).
 *
 * Shared rather than per-service because the partial unique index
 * `users_org_email_key` is byte-exact: if register lower-cases and invite does
 * not, `John@acme.com` and `john@acme.com` become two accounts in one tenant
 * and the index never notices. Apply at EVERY entry point — register, login,
 * invite, forgot-password, OAuth, seed, and the web's invite form.
 *
 * @example normalizeEmail(' John@Acme.com ') // 'john@acme.com'
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Whether an address has the only shape this product takes: exactly one `@`
 * and no double quote anywhere.
 *
 * **A quoted local part can hold an `@`**, and `isEmail` accepts one, so
 * `"x@acme.com@"@evil.example` is a valid address whose mailbox is on
 * evil.example while a first-`@` split reads it as acme.com, the domain a
 * tenant's sign-up and inbound sender rules trust. Applied ON TOP of a full
 * email validation, never instead of one, everywhere an address arrives: the
 * gateway's `@PublishedEmail()`, auth's tenant decisions, and the clients'
 * `EMAIL` check.
 *
 * @example isPlainAddress('maya@acme.com') // true
 * @example isPlainAddress('"x@acme.com@"@evil.example') // false
 */
export function isPlainAddress(email: string): boolean {
  const at = email.indexOf('@');
  return at > -1 && at === email.lastIndexOf('@') && !email.includes('"');
}

/**
 * An address with only the first and last letters of its name showing (just the
 * first for one or two), and its domain; `***` for anything else.
 *
 * Shared so a screen that masks an address itself shows what auth-service sends.
 *
 * @example maskEmail('maya@northwind.health') // 'm***a@northwind.health'
 */
export function maskEmail(email: string): string {
  const [local = '', domain] = email.split('@');
  if (!domain) return '***';
  const visible =
    local.length <= 2
      ? `${local[0] ?? ''}***`
      : `${local[0]}***${local.at(-1)}`;
  return `${visible}@${domain}`;
}
