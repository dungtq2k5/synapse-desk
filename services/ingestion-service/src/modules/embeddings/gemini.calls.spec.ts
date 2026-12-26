import { ApiError } from '@google/genai';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from '@synapsedesk/contracts';
import { DEFAULT_RATE_LIMIT_WAIT_MS, RateLimited } from './embedding.contract';
import { GeminiEmbeddingClient, retryDelayMs } from './gemini-embedding.client';
import type { EmbeddingInput } from './embedding.contract';

/** Any known model: the client passes it on as it came. */
const MODEL = EMBEDDING_MODEL;
/** Texts as a batch, each counted at ⌈length / 4⌉ tokens unless a row says. */
const inputs = (texts: readonly string[]): EmbeddingInput[] =>
  texts.map((text) => ({
    text,
    tokenCount: Math.max(1, Math.ceil(text.length / 4)),
  }));

function clientWith(embedContent: jest.Mock): GeminiEmbeddingClient {
  const client = new GeminiEmbeddingClient({
    getOrThrow: () => 'test-key',
    get: () => undefined,
  } as unknown as ConfigService);
  (client as unknown as { client: unknown }).client = {
    models: { embedContent },
  };
  return client;
}
const vector = (length = EMBEDDING_DIMENSION) =>
  new Array<number>(length).fill(0.1);

describe('GeminiEmbeddingClient: requests and failures', () => {
  afterEach(() => jest.restoreAllMocks());

  it('**asks for document-side vectors at the collection’s dimension**', async () => {
    const embedContent = jest.fn().mockResolvedValue({
      embeddings: [{ values: vector() }],
      metadata: { billableCharacterCount: 3 },
    });

    await clientWith(embedContent).embedBatch(inputs(['a']), EMBEDDING_MODEL);

    expect(embedContent).toHaveBeenCalledWith({
      model: EMBEDDING_MODEL,
      contents: [{ role: 'user', parts: [{ text: 'a' }] }],
      config: {
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: EMBEDDING_DIMENSION,
      },
    });
  });

  it('**nothing to embed asks nothing**', async () => {
    const embedContent = jest.fn();

    await expect(
      clientWith(embedContent).embedBatch(inputs([]), EMBEDDING_MODEL),
    ).resolves.toEqual({
      vectors: [],
      promptTokens: 0,
    });
    expect(embedContent).not.toHaveBeenCalled();
  });

  it('**charges the chunks’ counted tokens**, the Gemini API reporting none, with no warning', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const embedContent = jest.fn().mockResolvedValue({
      embeddings: [{ values: vector() }, { values: vector() }],
    });

    await expect(
      clientWith(embedContent).embedBatch(
        [
          { text: 'abcde', tokenCount: 120 },
          { text: 'abcd', tokenCount: 80 },
        ],
        EMBEDDING_MODEL,
      ),
    ).resolves.toMatchObject({ promptTokens: 200 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('**a Vertex character count is not charged**: the counted tokens are', async () => {
    const embedContent = jest.fn().mockResolvedValue({
      embeddings: [{ values: vector() }],
      metadata: { billableCharacterCount: 4000 },
    });

    await expect(
      clientWith(embedContent).embedBatch(
        [{ text: 'a', tokenCount: 37 }],
        EMBEDDING_MODEL,
      ),
    ).resolves.toMatchObject({ promptTokens: 37 });
  });

  it('**a vector of the wrong length, or none, is refused naming both lengths**', async () => {
    await expect(
      clientWith(
        jest.fn().mockResolvedValue({ embeddings: [{ values: vector(3) }] }),
      ).embedBatch(inputs(['a']), MODEL),
    ).rejects.toThrow(
      `Embedding provider returned a 3-dim vector; the collection is ${EMBEDDING_DIMENSION}-dim`,
    );
    await expect(
      clientWith(jest.fn().mockResolvedValue({ embeddings: [{}] })).embedBatch(
        inputs(['a']),
        MODEL,
      ),
    ).rejects.toThrow('returned a 0-dim vector');
    await expect(
      clientWith(jest.fn().mockResolvedValue({})).embedBatch(
        inputs(['a']),
        MODEL,
      ),
    ).rejects.toThrow('Embedding provider returned 0 vectors for 1 texts');
  });

  it('**a 429 or a timeout is a rate limit; any other failure is itself**', async () => {
    const limited = new ApiError({
      message: '{"retryDelay": "2s"}',
      status: 429,
    });
    await expect(
      clientWith(jest.fn().mockRejectedValue(limited)).embedBatch(
        inputs(['a']),
        MODEL,
      ),
    ).rejects.toMatchObject({
      waitMs: 2000,
    });

    const timedOut = Object.assign(new Error('x'), { name: 'AbortError' });
    const waited = await clientWith(jest.fn().mockRejectedValue(timedOut))
      .embedBatch(inputs(['a']), MODEL)
      .catch((error: unknown) => error);
    expect(waited).toBeInstanceOf(RateLimited);
    expect((waited as RateLimited).waitMs).toBe(DEFAULT_RATE_LIMIT_WAIT_MS);

    const other = new ApiError({ message: 'bad', status: 400 });
    await expect(
      clientWith(jest.fn().mockRejectedValue(other)).embedBatch(
        inputs(['a']),
        MODEL,
      ),
    ).rejects.toBe(other);
  });

  it('**reads the wait the provider asks for, fractions rounded up**', () => {
    expect(retryDelayMs('{"retryDelay": "1.5s"}')).toBe(1500);
    expect(retryDelayMs('{"retryDelay":"0.0001s"}')).toBe(1);
    expect(retryDelayMs('{"retryDelay" :  "12s"}')).toBe(12000);
    expect(retryDelayMs('{"retryDelay": "s"}')).toBe(
      DEFAULT_RATE_LIMIT_WAIT_MS,
    );
    expect(retryDelayMs('no delay here')).toBe(DEFAULT_RATE_LIMIT_WAIT_MS);
  });

  it('with no deadline configured, hands the SDK 30 s', () => {
    const client = new GeminiEmbeddingClient({
      getOrThrow: () => 'k',
      get: () => undefined,
    } as unknown as ConfigService);

    // The same field the configured-deadline row reads.
    const sdk = (
      client as unknown as { client: { httpOptions?: { timeout?: number } } }
    ).client;
    expect(sdk.httpOptions?.timeout).toBe(30_000);
  });
});
