import { Logger } from '@nestjs/common';
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from '@synapsedesk/contracts';
import { RateLimited } from './embedding.contract';
import { checkOllama, OllamaEmbeddingClient } from './ollama-embedding.client';
import type { EmbeddingInput } from './embedding.contract';

/** Any known model: the client passes it on as it came. */
const MODEL = EMBEDDING_MODEL;
/** Texts as a batch, each counted at ⌈length / 4⌉ tokens unless a row says. */
const inputs = (texts: readonly string[]): EmbeddingInput[] =>
  texts.map((text) => ({
    text,
    tokenCount: Math.max(1, Math.ceil(text.length / 4)),
  }));

const vector = () => new Array<number>(EMBEDDING_DIMENSION).fill(0.1);
const answer = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
  });

describe('OllamaEmbeddingClient: answers and failures', () => {
  const client = new OllamaEmbeddingClient('http://ollama.test', 2048);
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  it('**nothing to embed asks nothing**', async () => {
    await expect(client.embedBatch(inputs([]), MODEL)).resolves.toEqual({
      vectors: [],
      promptTokens: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('**charges the reported tokens**, or the chunks’ counted tokens when none are reported, warned', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    fetchSpy.mockResolvedValueOnce(
      answer({ embeddings: [vector()], prompt_eval_count: 12 }),
    );
    await expect(
      client.embedBatch(inputs(['abc']), MODEL),
    ).resolves.toMatchObject({
      promptTokens: 12,
    });
    expect(warn).not.toHaveBeenCalled();

    fetchSpy.mockResolvedValueOnce(
      answer({ embeddings: [vector(), vector()], prompt_eval_count: 0 }),
    );
    await expect(
      client.embedBatch(
        [
          { text: 'abcde', tokenCount: 30 },
          { text: 'abcd', tokenCount: 20 },
        ],
        MODEL,
      ),
    ).resolves.toMatchObject({ promptTokens: 50 });
    expect(warn).toHaveBeenCalledWith(
      "Ollama reported no token count; charging the chunks' counted tokens",
    );
  });

  it('**busy (503) or timed out is a rate limit to wait out**', async () => {
    fetchSpy.mockResolvedValueOnce(answer('busy', 503));
    await expect(
      client.embedBatch(inputs(['a']), MODEL),
    ).rejects.toBeInstanceOf(RateLimited);

    fetchSpy.mockRejectedValueOnce(
      Object.assign(new Error('t'), { name: 'TimeoutError' }),
    );
    await expect(
      client.embedBatch(inputs(['a']), MODEL),
    ).rejects.toBeInstanceOf(RateLimited);
  });

  it('**any other failure is an error naming it**', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(client.embedBatch(inputs(['a']), MODEL)).rejects.toThrow(
      'ECONNREFUSED',
    );

    fetchSpy.mockResolvedValueOnce(answer('no such model', 404));
    await expect(client.embedBatch(inputs(['a']), MODEL)).rejects.toThrow(
      `Ollama answered 404 for ${MODEL}: no such model`,
    );

    fetchSpy.mockResolvedValueOnce(answer({}));
    await expect(client.embedBatch(inputs(['a']), MODEL)).rejects.toThrow(
      'Embedding provider returned 0 vectors for 1 texts',
    );
  });
});

describe('the Ollama boot check', () => {
  const digest = 'sha256:0123456789abcdef';
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });
  afterEach(() => jest.restoreAllMocks());

  it('**passes for the model at its pinned digest, or with no pin**', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(answer({ models: [{ name: MODEL, digest }] })),
    );

    await expect(
      checkOllama('http://o', MODEL, { [MODEL]: digest }),
    ).resolves.toBeUndefined();
    await expect(checkOllama('http://o', MODEL, {})).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledWith(
      new URL('/api/tags', 'http://o'),
      expect.anything(),
    );
  });

  it('**a server that doesn’t answer says how to start it**', async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(answer('down', 500)));

    await expect(checkOllama('http://o', MODEL, {})).rejects.toThrow(
      "OLLAMA_BASE_URL http://o doesn't answer (Error: HTTP 500). Start it with `docker compose up -d ollama`, or set AI_EMBEDDING_PROVIDER back to gemini.",
    );
  });

  it('**a model not pulled says how to pull it**', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(answer({ models: [{ name: 'other' }] })),
    );
    await expect(checkOllama('http://o', MODEL, {})).rejects.toThrow(
      `Ollama at http://o has no ${MODEL}: run \`ollama pull ${MODEL}\`.`,
    );

    fetchSpy.mockImplementation(() => Promise.resolve(answer({})));
    await expect(checkOllama('http://o', MODEL, {})).rejects.toThrow(
      `has no ${MODEL}`,
    );
  });

  it('**other weights under the tag are refused, naming both digests’ starts**', async () => {
    fetchSpy.mockResolvedValue(
      answer({ models: [{ name: MODEL, digest: 'sha256:ffffffffffffffff' }] }),
    );

    await expect(
      checkOllama('http://o', MODEL, { [MODEL]: digest }),
    ).rejects.toThrow(
      `Ollama's ${MODEL} is sha256:fffff, not the pinned sha256:01234: the tag was re-pulled onto other weights.`,
    );
  });
});
