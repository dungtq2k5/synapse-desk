import { DEFAULT_SHUTDOWN_GRACE_MS } from '@synapsedesk/nest-common';
import { envValidationSchema } from './env.validation';

/** The env rules with a reason behind them: bounds, defaults, and the AI peers' test exemption. */
describe('the ticket-service env rules', () => {
  const validate = (env: Record<string, unknown>) =>
    envValidationSchema.validate(env, {
      allowUnknown: true,
      abortEarly: false,
    });
  const failure = (env: Record<string, unknown>, key: string) =>
    validate(env).error?.details.find((detail) => detail.path[0] === key);

  it('**the AI peers are required outside tests, and optional in them**', () => {
    for (const key of ['RAG_SERVICE_URL', 'INGESTION_SERVICE_URL']) {
      expect(failure({ NODE_ENV: 'production' }, key)?.type).toBe(
        'any.required',
      );
      expect(failure({ NODE_ENV: 'development' }, key)?.type).toBe(
        'any.required',
      );
      expect(failure({ NODE_ENV: 'test' }, key)).toBeUndefined();
    }
  });

  it('**refuses a negative Redis db, a pending-upload grace under 1 s and a negative shutdown grace**', () => {
    expect(failure({ REDIS_DB: -1 }, 'REDIS_DB')?.type).toBe('number.min');
    expect(failure({ REDIS_DB: 0 }, 'REDIS_DB')).toBeUndefined();
    expect(
      failure(
        { PENDING_UPLOAD_GRACE_SECONDS: 0 },
        'PENDING_UPLOAD_GRACE_SECONDS',
      )?.type,
    ).toBe('number.min');
    expect(
      failure(
        { PENDING_UPLOAD_GRACE_SECONDS: 1 },
        'PENDING_UPLOAD_GRACE_SECONDS',
      ),
    ).toBeUndefined();
    expect(failure({ SHUTDOWN_GRACE_MS: -1 }, 'SHUTDOWN_GRACE_MS')?.type).toBe(
      'number.min',
    );
    expect(
      failure({ SHUTDOWN_GRACE_MS: 0 }, 'SHUTDOWN_GRACE_MS'),
    ).toBeUndefined();
  });

  it('defaults what it may: Redis db 0, a one-hour upload grace, console audit on, the shared shutdown grace', () => {
    expect(validate({}).value).toMatchObject({
      REDIS_DB: 0,
      PENDING_UPLOAD_GRACE_SECONDS: 3600,
      AUDIT_LOG_TO_CONSOLE: true,
      SHUTDOWN_GRACE_MS: DEFAULT_SHUTDOWN_GRACE_MS,
    });
  });

  it('requires the runtime basics', () => {
    expect(failure({}, 'NODE_ENV')?.type).toBe('any.required');
    expect(failure({}, 'MESSAGE_EDIT_WINDOW_MINUTES')?.type).toBe(
      'any.required',
    );
  });
});
