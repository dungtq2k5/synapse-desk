/** @file Reading a value of a fixed vocabulary back off the wire or out of storage. */

/**
 * `value` as a member of `members`, or an error naming what it was meant to
 * be: a value this build doesn't know can't be shown, counted or acted on.
 *
 * @example asMember(PLAN_LIMIT_DIMENSIONS, 'seats', 'plan limit dimension') // 'seats'
 */
export function asMember<T extends string | number>(
  members: readonly T[],
  value: string | number,
  what: string,
): T {
  if (!(members as readonly (string | number)[]).includes(value)) {
    throw new Error(`Unknown ${what} '${value}'`);
  }

  return value as T;
}
