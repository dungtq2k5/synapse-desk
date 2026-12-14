import { RESEND_WAIT_SECONDS } from './codes';

/** A code that is out: where it went, how long it lasts, how many digits. */
export type CodeChallenge = {
  target: string;
  expiresInMinutes: number;
  codeLength: number;
};

/** Why a code can't be used, or couldn't be sent or checked. */
export type CodeProblem =
  | { kind: 'wrong'; attemptsRemaining: number }
  | { kind: 'out-of-attempts' }
  | { kind: 'expired' }
  | { kind: 'paused'; seconds: number | null }
  | { kind: 'failed'; message: string };

/** What a failed send means: wait the server's time, or a problem to show. */
export type SendRefusal =
  | { kind: 'limited'; seconds: number }
  | { kind: 'problem'; problem: CodeProblem };

/**
 * An HTTP refusal, read by its shape: the API client's `ApiError` carries a
 * `status` and a `retryAfterSeconds`. Read this way, client-logic needs no
 * runtime import of the client it serves.
 */
type Refusal = { status: number; retryAfterSeconds: number | null };

function refusalOf(failure: unknown): Refusal | null {
  if (!(failure instanceof Error)) return null;
  const { status, retryAfterSeconds } = failure as Partial<Refusal>;
  return typeof status === 'number'
    ? { status, retryAfterSeconds: retryAfterSeconds ?? null }
    : null;
}

/** A failure's words: an error's message, or what to check otherwise. */
function failureMessage(failure: unknown): string {
  return failure instanceof Error
    ? failure.message
    : 'Check your connection and try again.';
}

/**
 * The code still out, from the status check, as a challenge; null when none
 * is out. Its minutes are rounded up, and never under one.
 *
 * @example pendingChallenge({ pending: true, target: 'm***a@acme.test', expiresAt: '2026-10-17T12:04:01Z', codeLength: 6 }, Date.parse('2026-10-17T12:00:00Z')) // { target: 'm***a@acme.test', expiresInMinutes: 5, codeLength: 6 }
 */
export function pendingChallenge(
  status:
    | {
        pending: boolean;
        target: string | null;
        expiresAt: string | null;
        codeLength: number;
      }
    | null
    | undefined,
  now: number,
): CodeChallenge | null {
  if (!status?.pending || !status.target || !status.expiresAt) return null;
  return {
    target: status.target,
    expiresInMinutes: Math.max(
      1,
      Math.ceil((Date.parse(status.expiresAt) - now) / 60_000),
    ),
    codeLength: status.codeLength,
  };
}

/**
 * Why a code couldn't be sent: a 429 is a wait, the server's or
 * {@link RESEND_WAIT_SECONDS}; anything else is a problem in its own words.
 *
 * @example sendRefusal(new ApiError(429, null, 30)) // { kind: 'limited', seconds: 30 }
 */
export function sendRefusal(failure: unknown): SendRefusal {
  const refusal = refusalOf(failure);
  if (refusal?.status === 429) {
    return {
      kind: 'limited',
      seconds: refusal.retryAfterSeconds ?? RESEND_WAIT_SECONDS,
    };
  }
  return {
    kind: 'problem',
    problem: { kind: 'failed', message: failureMessage(failure) },
  };
}

/**
 * Why a code couldn't be checked: a 429 without a wait is out of attempts and
 * with one a pause; any other 4xx is an expired code; the rest failed, in its
 * own words.
 *
 * @example checkRefusal(new ApiError(429, null)) // { kind: 'out-of-attempts' }
 * @example checkRefusal(new ApiError(410, null)) // { kind: 'expired' }
 */
export function checkRefusal(failure: unknown): CodeProblem {
  const refusal = refusalOf(failure);
  if (refusal?.status === 429) {
    return refusal.retryAfterSeconds === null
      ? { kind: 'out-of-attempts' }
      : { kind: 'paused', seconds: refusal.retryAfterSeconds };
  }
  if (refusal && refusal.status < 500) return { kind: 'expired' };
  return { kind: 'failed', message: failureMessage(failure) };
}

/**
 * A check's answer: null when the code was right, else wrong with the tries
 * left (none when the answer says nothing).
 *
 * @example checkAnswer({ verified: false, attemptsRemaining: 2 }) // { kind: 'wrong', attemptsRemaining: 2 }
 */
export function checkAnswer(
  answer: { verified: boolean; attemptsRemaining: number } | undefined,
): CodeProblem | null {
  if (answer?.verified) return null;
  return { kind: 'wrong', attemptsRemaining: answer?.attemptsRemaining ?? 0 };
}

/** Whether a problem means this code is done: a new one has to be sent. */
export function isSpent(problem: CodeProblem | null): boolean {
  return problem?.kind === 'out-of-attempts' || problem?.kind === 'expired';
}

/**
 * Seconds until another code can be sent; 0 once it can.
 *
 * @example resendIn(61_000, 1_000) // 60
 */
export function resendIn(resendAt: number, now: number): number {
  return resendAt > now ? (resendAt - now) / 1000 : 0;
}
