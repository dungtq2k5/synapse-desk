/** A UUID of any version, in hex groups of 8-4-4-4-12. */
const UUID_TEXT =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * A whole string that is a UUID of any version, either case.
 *
 * @example UUID_PATTERN.test('3f2b8c1e-9d4a-11ee-8c90-0242ac120002') // true
 */
export const UUID_PATTERN = new RegExp(`^${UUID_TEXT}$`, 'i');

/**
 * A whole string that is a version 4 UUID as `crypto.randomUUID()` writes it:
 * lowercase, version nibble `4`, variant `8`–`b`.
 *
 * @example UUID_V4_PATTERN.test(crypto.randomUUID()) // true
 */
export const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Every UUID inside a longer text, either case. Global, so it keeps
 * `lastIndex` between `test`/`exec` calls: use it with `replace` or
 * `matchAll`, which start from the beginning each time.
 *
 * @example 'id 3f2b8c1e-9d4a-11ee-8c90-0242ac120002'.replace(UUID_IN_TEXT, '<uuid>') // 'id <uuid>'
 */
export const UUID_IN_TEXT = new RegExp(UUID_TEXT, 'giu');
