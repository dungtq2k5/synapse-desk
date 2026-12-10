/** @file URL tidying shared by every service that builds links from configuration. */

/**
 * Strips trailing slashes without a regex.
 *
 * `/\/+$/` is the obvious version and a backtracking hazard: on an input of
 * many slashes the engine retries every way of splitting the `+` group. This is
 * linear and needs no reasoning about the regex engine.
 *
 * @example stripTrailingSlashes('https://app.test//') // 'https://app.test'
 */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;

  return value.slice(0, end);
}
