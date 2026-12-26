import Joi from 'joi';
import { DATABASE_SERVICE_ENV, REDIS_DB_ENV } from './base-env.config';

describe('the variables a service with its own database reads', () => {
  const schema = Joi.object({ ...DATABASE_SERVICE_ENV, ...REDIS_DB_ENV });
  const ENV = {
    NODE_ENV: 'test',
    APP_VERSION: '1.0.0',
    BUILD_SHA: 'abc',
    BUILD_TIME: '2026-12-25T00:00:00Z',
    REDIS_URL: 'redis://localhost',
    NATS_URL: 'nats://localhost',
    GRPC_HOST: '0.0.0.0',
    GRPC_PORT: '50051',
    DATABASE_URL: 'postgres://localhost/x',
    NATS_MONITOR_URL: 'http://localhost:8222',
  };

  it('starts with these, and defaults only the rest', () => {
    const { error, value } = schema.validate(ENV) as Joi.ValidationResult<
      Record<string, unknown>
    >;

    expect(error).toBeUndefined();
    expect(value).toMatchObject({
      GRPC_PORT: 50051,
      AUDIT_LOG_TO_CONSOLE: true,
      REDIS_DB: 0,
    });
    expect(value.SHUTDOWN_GRACE_MS).toBeGreaterThan(0);
  });

  it.each(Object.keys(ENV))('**refuses to start without %s**', (name) => {
    expect(schema.validate({ ...ENV, [name]: undefined }).error?.message).toBe(
      `"${name}" is required`,
    );
  });

  it.each([
    ['NODE_ENV', 'prod'],
    ['BUILD_TIME', 'yesterday'],
    ['NATS_MONITOR_URL', 'localhost'],
    ['SHUTDOWN_GRACE_MS', -1],
    ['REDIS_DB', -1],
    ['REDIS_DB', 1.5],
  ])('refuses %s=%s', (name, value) => {
    expect(schema.validate({ ...ENV, [name]: value }).error?.message).toContain(
      `"${name}" must be`,
    );
  });
});
