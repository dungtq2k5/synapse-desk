import { EMBEDDING_DIMENSION } from '@synapsedesk/contracts';
import {
  EmbeddingClient,
  EmbeddingResult,
  countedTokens,
  type EmbeddingInput,
} from '../../src/modules/embeddings/embedding.contract';

/**
 * A substitute that HONORS the embedding contract.
 *
 * A maximally permissive fake — return whatever, never throw — makes every
 * pipeline test pass while the production path stays broken in exactly the way
 * the test claimed to cover. This one keeps the properties the pipeline depends
 * on:
 *
 *   - **one vector per text, in input order** — the caller zips these against
 *     chunk rows by index, so a reordered or short response silently attaches
 *     vectors to the wrong chunks;
 *   - **the right dimensionality**, so a Qdrant upsert rejected in production is
 *     rejected here;
 *   - **a real `promptTokens`**, so ledger rows and the quota counter carry
 *     production-shaped numbers;
 *   - **it throws on failure**, because the pipeline's recovery path is built on
 *     that.
 *
 * Vectors are DETERMINISTIC from the text, so a retrieval assertion is
 * reproducible rather than passing on whichever random vector landed nearest.
 */
export class FakeEmbeddingClient implements EmbeddingClient {
  /** Every batch it was asked for — the "was the cap respected" assertions. */
  readonly calls: Array<{ texts: string[]; model: string }> = [];

  /** Set to make the next call fail, for the FAILED-path tests. */
  failNext: Error | null = null;

  /** How many calls in a row `failNext` fails; one unless a test says more. */
  failTimes = 1;

  // `async` with nothing to await, deliberately. It implements an async
  // interface, and the keyword is what turns the `failNext` throw below into a
  // REJECTED promise rather than a synchronous throw — which is the difference
  // between `embedBatch().catch(...)` working and blowing up. Returning the
  // object directly (rather than `Promise.resolve(...)`) is what `async`
  // already does for us.
  // eslint-disable-next-line @typescript-eslint/require-await
  async embedBatch(
    inputs: readonly EmbeddingInput[],
    model: string,
  ): Promise<EmbeddingResult> {
    const texts = inputs.map((input) => input.text);
    this.calls.push({ texts, model });

    if (this.failNext) {
      const error = this.failNext;
      // Cleared so a test can prove RECOVERY: fail once, re-run, complete.
      this.failTimes -= 1;
      if (this.failTimes <= 0) {
        this.failNext = null;
        this.failTimes = 1;
      }
      throw error;
    }

    return {
      vectors: texts.map((text) => vectorFor(text)),
      promptTokens: countedTokens(inputs),
    };
  }

  reset(): void {
    this.calls.length = 0;
    this.failNext = null;
    this.failTimes = 1;
  }
}

/**
 * A deterministic unit-ish vector derived from the text.
 *
 * Never all-zero: cosine distance is undefined for a zero vector and Qdrant
 * rejects it, so a fake that returned zeros would fail at the upsert for a
 * reason having nothing to do with the test.
 */
function vectorFor(text: string): number[] {
  let seed = 2_166_136_261;
  for (let index = 0; index < text.length; index += 1) {
    seed ^= text.codePointAt(index) ?? 0;
    seed = Math.imul(seed, 16_777_619);
  }

  const vector: number[] = [];
  let state = seed >>> 0;

  for (let index = 0; index < EMBEDDING_DIMENSION; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    vector.push(state / 4_294_967_296 + 0.001);
  }

  return vector;
}
