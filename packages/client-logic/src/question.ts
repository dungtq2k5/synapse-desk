import { minutesFrom } from './sign-in';
import {
  compareAlphabetically,
  QUESTION_RETRY_DELAYS_MS,
} from '@synapsedesk/contracts';
import { retryAfterOf, statusOf } from './failure';

export { QUESTION_RETRY_DELAYS_MS };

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

/** Why a question or a new ticket wasn't sent, as its form shows it. */
export type QuestionFailure =
  | { kind: 'failed' }
  | { kind: 'busy'; minutes: number }
  /** No answer through every retry: it may arrive in My requests. */
  | { kind: 'pending' };

/**
 * What a form shows for an outcome that opened nothing. A `sent` whose answer
 * held nothing is `failed`; a `busy` with no wait named says 1 minute.
 *
 * @example questionFailure({ kind: 'busy', retryAfterSeconds: 90 }) // { kind: 'busy', minutes: 2 }
 */
export function questionFailure(
  outcome: QuestionOutcome<unknown>,
): QuestionFailure {
  if (outcome.kind === 'busy') {
    return {
      kind: 'busy',
      minutes: minutesFrom(outcome.retryAfterSeconds ?? 60),
    };
  }
  return { kind: outcome.kind === 'pending' ? 'pending' : 'failed' };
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
      const key = JSON.stringify([
        text.trim(),
        [...filePaths].sort(compareAlphabetically),
      ]);
      if (held?.key !== key) held = { key, id: newId() };
      return held.id;
    },
  };
}
