import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiError, GoogleGenAI } from '@google/genai';
import { EMBEDDING_DIMENSION } from '@synapsedesk/contracts';
import {
  DEFAULT_RATE_LIMIT_WAIT_MS,
  EmbeddingClient,
  EmbeddingResult,
  isTimeout,
  RateLimited,
} from './embedding.contract';

/**
 * The wait a Gemini 429 asks for, in milliseconds: its `RetryInfo` detail's
 * `retryDelay` (`"7s"`, `"0.5s"`), which the SDK leaves inside the error's
 * message as JSON. The default when it carries none.
 *
 * @example retryDelayMs('{"error":{"details":[{"retryDelay":"7s"}]}}') // 7000
 */
export function retryDelayMs(message: string): number {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message);
  return match
    ? Math.ceil(Number(match[1]) * 1000)
    : DEFAULT_RATE_LIMIT_WAIT_MS;
}

/**
 * Characters per token, for turning a character count into the tokens the
 * model is priced in. The same ratio as rag-service's query side.
 */
const CHARS_PER_TOKEN = 4;

/**
 * The real embedding provider.
 *
 * **It names no model.** The model arrives as an argument, resolved by the
 * caller from `settingsFor(orgId)`, and the reason
 * `scripts/check-model-literals.mjs` passes over this file rather than
 * allowlisting it.
 */
@Injectable()
export class GeminiEmbeddingClient implements EmbeddingClient {
  private readonly logger = new Logger(GeminiEmbeddingClient.name);
  /** Whether the once-per-process estimate warning has been logged. */
  private estimateNoted = false;

  private readonly client: GoogleGenAI;

  constructor(private readonly configService: ConfigService) {
    this.client = new GoogleGenAI({
      apiKey: this.configService.getOrThrow<string>('GEMINI_API_KEY'),
      // A deadline on every request: without one, a request Gemini accepts
      // and never answers holds the job (or `ai:reembed`) open indefinitely.
      httpOptions: {
        timeout: Number(
          this.configService.get('GEMINI_EMBED_TIMEOUT_MS') ?? 30_000,
        ),
      },
    });
  }

  async embedBatch(texts: string[], model: string): Promise<EmbeddingResult> {
    if (texts.length === 0) return { vectors: [], promptTokens: 0 };

    const response = await this.client.models
      .embedContent({
        model,
        // **One content per text, not the strings themselves.** The SDK reads a
        // string array as the parts of ONE content, and the model then answers
        // with one vector for the whole batch (measured: 3 texts, 1 vector).
        contents: texts.map((text) => ({ role: 'user', parts: [{ text }] })),
        config: {
          // `RETRIEVAL_DOCUMENT`, not the default. Gemini embeds asymmetrically:
          // documents and queries go into the same space through different task
          // types, and using one type for both measurably degrades retrieval.
          // The query side passes `RETRIEVAL_QUERY` — in the other service, in
          // the other language, which is exactly why it is stated here too.
          taskType: 'RETRIEVAL_DOCUMENT',
          outputDimensionality: EMBEDDING_DIMENSION,
        },
      })
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 429) {
          throw new RateLimited(retryDelayMs(error.message), error);
        }
        // Past the deadline: retried like a rate limit, within its cap.
        if (isTimeout(error)) {
          throw new RateLimited(DEFAULT_RATE_LIMIT_WAIT_MS, error);
        }
        throw error;
      });

    const embeddings = response.embeddings ?? [];

    // A short response is not something to paper over with empty vectors. The
    // caller zips these against chunk rows by INDEX, so a length mismatch
    // silently attaches vectors to the wrong chunks and retrieval returns
    // confidently wrong passages with nothing failing anywhere.
    if (embeddings.length !== texts.length) {
      throw new Error(
        `Embedding provider returned ${embeddings.length} vectors for ${texts.length} texts`,
      );
    }

    const vectors = embeddings.map((embedding) => {
      const values = embedding.values ?? [];
      if (values.length !== EMBEDDING_DIMENSION) {
        throw new Error(
          `Embedding provider returned a ${values.length}-dim vector; the collection is ${EMBEDDING_DIMENSION}-dim`,
        );
      }
      return values;
    });

    return {
      vectors,
      promptTokens: this.billableTokens(
        response.metadata?.billableCharacterCount,
        texts,
      ),
    };
  }

  /**
   * The tokens to charge for a batch. Never zero for a non-empty batch.
   *
   * The model is priced per TOKEN, and no response carries tokens:
   * `billableCharacterCount` is characters, and only Vertex sends it. So
   * Vertex's count is converted, and the Gemini API (which this client uses
   * with an API key, and which reports nothing) is charged an estimate from
   * the texts, rounded up per text. Zero would meter as free, the hole the
   * pricing table exists to close.
   *
   * The estimate is the usual case, not a fault, so it is said once per
   * process rather than on every batch.
   *
   * @example billableTokens(undefined, ['abcde', 'abcd']) // 3
   */
  private billableTokens(
    characters: number | undefined,
    texts: string[],
  ): number {
    if (characters !== undefined && characters > 0) {
      return Math.ceil(characters / CHARS_PER_TOKEN);
    }

    if (!this.estimateNoted) {
      this.estimateNoted = true;
      this.logger.warn(
        `Embedding responses carry no usage count (the Gemini API reports none); charging an estimate of one token per ${CHARS_PER_TOKEN} characters`,
      );
    }

    return texts.reduce(
      (total, text) =>
        total + Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN)),
      0,
    );
  }
}
