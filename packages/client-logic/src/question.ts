/**
 * The waits before each retry of a question that got no answer, or that the
 * server is still sending (409): three retries over about 15 seconds. The
 * question keeps its `clientRequestId` across them, so the server returns
 * the conversation the first try made rather than a second one.
 */
export const QUESTION_RETRY_DELAYS_MS = [1_000, 4_000, 10_000] as const;

/** What sending a question came to. */
export type QuestionOutcome<T> =
  | { kind: 'sent'; value: T }
  /** No answer through every retry: it may still arrive in My requests. */
  | { kind: 'pending' }
  | { kind: 'busy'; retryAfterSeconds: number | null }
  | { kind: 'failed' };

/**
 * Sends a question, retrying while there's no answer: a network error, a 5xx,
 * or a 409 (the server is still creating it from an earlier try). A 429 is
 * `busy` and any other refusal `failed`, neither retried. Past the last retry
 * it's `pending`, never `failed`: the question may well exist, and inviting a
 * fresh submit is how a person ends up with two.
 *
 * @example const outcome = await sendQuestion(() => chatControllerStartV1(body));
 */
export async function sendQuestion<T>(
  send: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<QuestionOutcome<T>> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return { kind: 'sent', value: await send() };
    } catch (error) {
      const status = statusOf(error);
      if (status === 429) {
        return { kind: 'busy', retryAfterSeconds: retryAfterOf(error) };
      }
      const noAnswer = status === null || status >= 500 || status === 409;
      if (!noAnswer) return { kind: 'failed' };
      const delay = QUESTION_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) return { kind: 'pending' };
      await wait(delay);
    }
  }
}

/** An error's HTTP status, or null when no answer came (a network error). */
function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

function retryAfterOf(error: unknown): number | null {
  const seconds = (error as { retryAfterSeconds?: unknown } | null)
    ?.retryAfterSeconds;
  return typeof seconds === 'number' ? seconds : null;
}

/**
 * The id a question keeps across its retries: the same while its text and
 * files are the same, a new one once either changes (a different question).
 *
 * @example const ids = questionIds(); ids.for(text, paths) // same id until text or paths change
 */
export function questionIds(newId: () => string = () => crypto.randomUUID()) {
  let held: { key: string; id: string } | null = null;
  return {
    for(text: string, filePaths: readonly string[]): string {
      const key = JSON.stringify([text.trim(), [...filePaths].sort()]);
      if (held?.key !== key) held = { key, id: newId() };
      return held.id;
    },
  };
}
