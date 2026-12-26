/**
 * A content type without its parameters, lower-cased: what an allowlist and a
 * sniffer compare. Empty for a missing one.
 *
 * Shared because a comparison that forgets the parameters refuses a type it
 * accepts: `image/png; charset=binary` is `image/png`.
 *
 * @example mimeEssence('audio/webm;codecs=opus') // 'audio/webm'
 */
export function mimeEssence(contentType: string | null | undefined): string {
  return (contentType ?? '').split(';')[0].trim().toLowerCase();
}
