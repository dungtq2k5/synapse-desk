/** @file Masking for values that must never appear in full pre-auth (conventions §8.3). */

/** The stars every mask carries, however many digits they hide. */
const STARS = '******';

/**
 * Hides most of a phone number while leaving the last digits, which is how
 * users recognize their own: `+447700900123` -> `+44******0123`.
 *
 * Counted in digits, spaces and punctuation removed. Ten or more keep the
 * leading two (and a `+`) and the last four; fewer keep only the last two, so
 * a short number (a seven-digit Niue one is valid) is never shown nearly
 * whole; fewer than four keep none. **The stars are fixed**, so the mask does
 * not tell the number's length either.
 *
 * @example maskPhoneNumber('+683 4002') // '******02'
 */
export function maskPhoneNumber(phoneNumber: string): string {
  const digits = phoneNumber.replace(/\D/g, '');
  if (digits.length < 4) return STARS;
  if (digits.length < 10) return `${STARS}${digits.slice(-2)}`;

  const plus = phoneNumber.trim().startsWith('+') ? '+' : '';
  return `${plus}${digits.slice(0, 2)}${STARS}${digits.slice(-4)}`;
}
