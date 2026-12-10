/** @file The one normalization every email address gets, on servers and clients alike. */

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
