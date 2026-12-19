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
 * Any substitute must honor this contract completely: same return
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
   * The tokens charged for the batch: the provider's own count when it gives
   * one (Ollama's `prompt_eval_count`), otherwise the chunks' `cl100k_base`
   * counts summed ({@link countedTokens}). The Gemini API reports none for an
   * embedding. This number is money (RDM §1.14); never zero for a batch.
   */
  promptTokens: number;
};

/**
 * One text to embed, with its tokens as the chunker counted them
 * (`cl100k_base`, stored as `document_chunks.token_count`): the count a
 * provider that reports none is charged by.
 */
export type EmbeddingInput = { text: string; tokenCount: number };

/**
 * A batch's tokens as the chunker counted them, never zero for a non-empty
 * batch: a zero-token call would meter as free.
 *
 * @example countedTokens([{ text: 'a', tokenCount: 120 }, { text: 'b', tokenCount: 80 }]) // 200
 */
export function countedTokens(inputs: readonly EmbeddingInput[]): number {
  if (inputs.length === 0) return 0;
  return Math.max(
    1,
    inputs.reduce((total, input) => total + input.tokenCount, 0),
  );
}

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
   * Embeds a batch, returning one vector per input in input order.
   *
   * @throws RateLimited when the provider refuses the call for its rate limit.
   * @throws when the provider fails otherwise. The caller marks the job FAILED and
   *   leaves the chunk rows without a `vector_point_id` — recoverable by
   *   re-running, which is why it must throw rather than return empties.
   */
  embedBatch(
    inputs: readonly EmbeddingInput[],
    model: AiModel,
  ): Promise<EmbeddingResult>;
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
