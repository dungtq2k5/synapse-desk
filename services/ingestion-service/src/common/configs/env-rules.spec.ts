import { DEFAULT_AI_PROVIDERS } from '@synapsedesk/contracts';
import { DEFAULT_SHUTDOWN_GRACE_MS } from '@synapsedesk/nest-common';
import { envValidationSchema } from './env.validation';

/** The env rules with a reason behind them: the AI peers, the Ollama settings, bounds and defaults. */
describe('the ingestion-service env rules', () => {
  const validate = (env: Record<string, unknown>) =>
    envValidationSchema.validate(env, {
      allowUnknown: true,
      abortEarly: false,
    });
  const failure = (env: Record<string, unknown>, key: string) =>
    validate(env).error?.details.find((detail) => detail.path[0] === key);

  it('**rag-service is required outside tests, and optional in them**', () => {
    expect(failure({ NODE_ENV: 'development' }, 'RAG_SERVICE_URL')?.type).toBe(
      'any.required',
    );
    expect(failure({ NODE_ENV: 'test' }, 'RAG_SERVICE_URL')).toBeUndefined();
  });

  it('**a Gemini key is required to embed with Gemini, and not with Ollama, offline, or in tests**', () => {
    const dev = { NODE_ENV: 'development' };

    expect(failure(dev, 'GEMINI_API_KEY')?.type).toBe('any.required');
    expect(
      failure({ ...dev, AI_EMBEDDING_PROVIDER: 'gemini' }, 'GEMINI_API_KEY')
        ?.type,
    ).toBe('any.required');
    expect(
      failure({ ...dev, AI_EMBEDDING_PROVIDER: 'ollama' }, 'GEMINI_API_KEY'),
    ).toBeUndefined();
    expect(
      failure({ ...dev, INGESTION_OFFLINE_MODEL: 'true' }, 'GEMINI_API_KEY'),
    ).toBeUndefined();
    expect(
      failure({ ...dev, INGESTION_OFFLINE_MODEL: true }, 'GEMINI_API_KEY'),
    ).toBeUndefined();
    expect(
      failure({ ...dev, INGESTION_OFFLINE_MODEL: false }, 'GEMINI_API_KEY')
        ?.type,
    ).toBe('any.required');
    expect(failure({ NODE_ENV: 'test' }, 'GEMINI_API_KEY')).toBeUndefined();
  });

  it('**Ollama’s URL is required to embed with Ollama, and must be http(s)**', () => {
    expect(
      failure({ AI_EMBEDDING_PROVIDER: 'ollama' }, 'OLLAMA_BASE_URL')?.type,
    ).toBe('any.required');
    expect(
      failure({ AI_EMBEDDING_PROVIDER: 'gemini' }, 'OLLAMA_BASE_URL'),
    ).toBeUndefined();
    expect(
      failure({ OLLAMA_BASE_URL: 'ftp://ollama' }, 'OLLAMA_BASE_URL')?.type,
    ).toBe('string.uriCustomScheme');
    expect(
      failure({ OLLAMA_BASE_URL: 'https://ollama' }, 'OLLAMA_BASE_URL'),
    ).toBeUndefined();
    expect(
      failure({ AI_EMBEDDING_PROVIDER: 'openai' }, 'AI_EMBEDDING_PROVIDER')
        ?.type,
    ).toBe('any.only');
  });

  it.each([
    ['OLLAMA_NUM_CTX', 512],
    ['GEMINI_EMBED_TIMEOUT_MS', 1000],
    ['OLLAMA_EMBED_TIMEOUT_MS', 1000],
    ['SHUTDOWN_GRACE_MS', 0],
  ])('**%s is at least %i**', (key, min) => {
    expect(failure({ [key]: min - 1 }, key)?.type).toBe('number.min');
    expect(failure({ [key]: min }, key)).toBeUndefined();
  });

  it('defaults what it may', () => {
    expect(validate({}).value).toMatchObject({
      AI_EMBEDDING_PROVIDER: DEFAULT_AI_PROVIDERS.embedding,
      OLLAMA_NUM_CTX: 8192,
      GEMINI_EMBED_TIMEOUT_MS: 30_000,
      OLLAMA_EMBED_TIMEOUT_MS: 120_000,
      AUDIT_LOG_TO_CONSOLE: true,
      INGESTION_OFFLINE_MODEL: false,
      SHUTDOWN_GRACE_MS: DEFAULT_SHUTDOWN_GRACE_MS,
    });
  });
});
