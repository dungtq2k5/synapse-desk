import { type AiModel } from '@synapsedesk/contracts';
/**
 * @file The embedding capability, as an interface plus a token.
 *
 * A TypeScript interface is erased at compile time and cannot be an injection
 * token, so the symbol below is what modules actually bind. The value of
 * doing it this way is not abstraction for its own sake: it is that the
 * pipeline's tests run against a substitute with **no network and no API key**,
 * and they still exercise the real batching, the real ledger writes and the
 * real Qdrant upserts.
 *
 * Any substitute must honour this contract completely: same return
 * shape, same failure mode, same relationship between input and output length.
 * A fake that returns fewer vectors than it was given texts, or that never
 * throws, makes the pipeline tests pass while the production path is broken in
 * exactly the way the test claimed to cover.
 */

export const EMBEDDING_CLIENT = Symbol('EMBEDDING_CLIENT');

export type EmbeddingResult = {
  /**
   * One vector per input text, **in the same order**.
   *
   * The order is load-bearing: the caller zips these against the chunk rows it
   * already wrote, so a reordered response silently attaches every chunk's
   * vector to a different chunk. Nothing errors — retrieval simply returns
   * confidently wrong passages.
   */
  vectors: number[][];
  /**
   * Prompt tokens as reported BY THE API, never estimated.
   *
   * The chunker's token counts are a deliberate approximation used for
   * splitting; this number is money (RDM §1.14), so it comes from the provider
   * or it is not used.
   */
  promptTokens: number;
};

/** The wait when a rate-limit answer doesn't say how long. */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 10_000;

/**
 * The provider refused the call for its rate limit, and asks for a wait. The
 * caller waits `waitMs` and sends the same batch again; a refused call costs
 * nothing, so nothing is charged for it.
 */
export class RateLimited extends Error {
  constructor(
    readonly waitMs: number,
    readonly cause?: unknown,
  ) {
    super(`The embedding provider is rate limited; retry in ${waitMs} ms`);
    this.name = 'RateLimited';
  }
}

export interface EmbeddingClient {
  /**
   * Embeds a batch, returning one vector per text in input order.
   *
   * @throws RateLimited when the provider refuses the call for its rate limit.
   * @throws when the provider fails otherwise. The caller marks the job FAILED and
   *   leaves the chunk rows without a `vector_point_id` — recoverable by
   *   re-running, which is why it must throw rather than return empties.
   */
  embedBatch(texts: string[], model: AiModel): Promise<EmbeddingResult>;
}

/**
 * Whether a failure is a request that passed its deadline: an `AbortSignal`
 * timeout from `fetch`, or the Gemini SDK's own, which arrives as an abort.
 */
export function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  const raw = (error as { message?: unknown } | null)?.message;
  const message = typeof raw === 'string' ? raw : '';
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /timed? ?out|aborted/i.test(message)
  );
}
