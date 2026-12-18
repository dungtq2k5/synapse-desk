import { ApiError } from '@google/genai';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from '@synapsedesk/contracts';
import { DEFAULT_RATE_LIMIT_WAIT_MS, RateLimited } from './embedding.contract';
import { GeminiEmbeddingClient, retryDelayMs } from './gemini-embedding.client';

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

    await clientWith(embedContent).embedBatch(['a'], EMBEDDING_MODEL);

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
      clientWith(embedContent).embedBatch([], EMBEDDING_MODEL),
    ).resolves.toEqual({
      vectors: [],
      promptTokens: 0,
    });
    expect(embedContent).not.toHaveBeenCalled();
  });

  it('**no usage count charges a token per four characters, rounded up per text, warned once per process**', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const embedContent = jest.fn().mockResolvedValue({
      embeddings: [{ values: vector() }, { values: vector() }],
    });
    const client = clientWith(embedContent);

    await expect(
      client.embedBatch(['abcde', 'abcd'], EMBEDDING_MODEL),
    ).resolves.toMatchObject({ promptTokens: 3 });
    await expect(
      client.embedBatch(['abcde', 'abcd'], EMBEDDING_MODEL),
    ).resolves.toMatchObject({ promptTokens: 3 });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Embedding responses carry no usage count (the Gemini API reports none); charging an estimate of one token per 4 characters',
    );
  });

  it.each([
    [1, 1],
    [4, 1],
    [5, 2],
    [42, 11],
  ])(
    '**Vertex’s %i billable characters are charged as %i token(s)**, unwarned',
    async (characters, tokens) => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => {});
      const embedContent = jest.fn().mockResolvedValue({
        embeddings: [{ values: vector() }],
        metadata: { billableCharacterCount: characters },
      });

      await expect(
        clientWith(embedContent).embedBatch(['a'], EMBEDDING_MODEL),
      ).resolves.toMatchObject({ promptTokens: tokens });
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('**a vector of the wrong length, or none, is refused naming both lengths**', async () => {
    await expect(
      clientWith(
        jest.fn().mockResolvedValue({ embeddings: [{ values: vector(3) }] }),
      ).embedBatch(['a'], 'm'),
    ).rejects.toThrow(
      `Embedding provider returned a 3-dim vector; the collection is ${EMBEDDING_DIMENSION}-dim`,
    );
    await expect(
      clientWith(jest.fn().mockResolvedValue({ embeddings: [{}] })).embedBatch(
        ['a'],
        'm',
      ),
    ).rejects.toThrow('returned a 0-dim vector');
    await expect(
      clientWith(jest.fn().mockResolvedValue({})).embedBatch(['a'], 'm'),
    ).rejects.toThrow('Embedding provider returned 0 vectors for 1 texts');
  });

  it('**a 429 or a timeout is a rate limit; any other failure is itself**', async () => {
    const limited = new ApiError({
      message: '{"retryDelay": "2s"}',
      status: 429,
    });
    await expect(
      clientWith(jest.fn().mockRejectedValue(limited)).embedBatch(['a'], 'm'),
    ).rejects.toMatchObject({
      waitMs: 2000,
    });

    const timedOut = Object.assign(new Error('x'), { name: 'AbortError' });
    const waited = await clientWith(jest.fn().mockRejectedValue(timedOut))
      .embedBatch(['a'], 'm')
      .catch((error: unknown) => error);
    expect(waited).toBeInstanceOf(RateLimited);
    expect((waited as RateLimited).waitMs).toBe(DEFAULT_RATE_LIMIT_WAIT_MS);

    const other = new ApiError({ message: 'bad', status: 400 });
    await expect(
      clientWith(jest.fn().mockRejectedValue(other)).embedBatch(['a'], 'm'),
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
