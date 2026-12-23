/**
 * A failed call, read by its shape: the API client's `ApiError` carries a
 * `status` and a `retryAfterSeconds`. Read this way, client-logic needs no
 * runtime import of the client it serves.
 */

/** An error's HTTP status, or null when no answer came (a network error). */
export function statusOf(error: unknown): number | null {
  if (!(error instanceof Error)) return null;
  const { status } = error as { status?: unknown };
  return typeof status === 'number' ? status : null;
}

/** A 429's wait in seconds, or null when the answer named none. */
export function retryAfterOf(error: unknown): number | null {
  const seconds = (error as { retryAfterSeconds?: unknown } | null)
    ?.retryAfterSeconds;
  return typeof seconds === 'number' ? seconds : null;
}

/**
 * What to tell a person about a failed call: the server's own words when it
 * answered, and to check the connection when it didn't. A network error's own
 * text ("Failed to fetch") is never shown.
 *
 * @example serverMessage(new ApiError(409, { error: 'Already assigned!' })) // 'Already assigned!'
 * @example serverMessage(new TypeError('Failed to fetch')) // 'Check your connection and try again.'
 */
export function serverMessage(error: unknown): string {
  return statusOf(error) !== null
    ? (error as Error).message
    : 'Check your connection and try again.';
}
