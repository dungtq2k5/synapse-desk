import { DEFAULT_SHUTDOWN_GRACE_MS } from '@synapsedesk/nest-common';
import {
  envValidationSchema,
  PUBLISHED_SUPER_ADMIN_PASSWORDS,
} from './env.validation';

/** The env rules with a reason behind them: bounds, defaults, the fake-Stripe and seed refusals. */
describe('the auth-service env rules', () => {
  const failure = (env: Record<string, unknown>, key: string) =>
    envValidationSchema
      .validate(env, { allowUnknown: true, abortEarly: false })
      .error?.details.find((detail) => detail.path[0] === key);

  it('**the two-step master key is at least 32 characters**', () => {
    expect(
      failure(
        { TWO_FACTOR_MASTER_KEY: 'k'.repeat(31) },
        'TWO_FACTOR_MASTER_KEY',
      )?.type,
    ).toBe('string.min');
    expect(
      failure(
        { TWO_FACTOR_MASTER_KEY: 'k'.repeat(32) },
        'TWO_FACTOR_MASTER_KEY',
      ),
    ).toBeUndefined();
    expect(failure({}, 'TWO_FACTOR_MASTER_KEY')?.type).toBe('any.required');
  });

  it('**a fake Stripe host is http(s), and refused in production**', () => {
    expect(
      failure({ STRIPE_API_BASE_URL: 'ftp://stripe' }, 'STRIPE_API_BASE_URL')
        ?.type,
    ).toBe('string.uriCustomScheme');
    expect(
      failure(
        { STRIPE_API_BASE_URL: 'http://stripe-mock:12111' },
        'STRIPE_API_BASE_URL',
      ),
    ).toBeUndefined();
    expect(
      failure(
        { NODE_ENV: 'production', STRIPE_API_BASE_URL: 'https://stripe.test' },
        'STRIPE_API_BASE_URL',
      )?.type,
    ).toBe('any.unknown');
  });

  it('**the system user’s address is checked for syntax, not routability**', () => {
    expect(
      failure(
        { SYSTEM_USER_EMAIL: 'system@synapsedesk.internal' },
        'SYSTEM_USER_EMAIL',
      ),
    ).toBeUndefined();
    expect(
      failure({ SYSTEM_USER_EMAIL: 'not-an-address' }, 'SYSTEM_USER_EMAIL')
        ?.type,
    ).toBe('string.email');
  });

  it('**a weak Super Admin password is refused saying what it needs**', () => {
    expect(
      failure(
        { NODE_ENV: 'test', SUPER_ADMIN_PASSWORD: 'alllowercase1!' },
        'SUPER_ADMIN_PASSWORD',
      )?.message,
    ).toBe(
      'SUPER_ADMIN_PASSWORD needs a lowercase letter, an uppercase letter, a digit and a symbol.',
    );
  });

  it('**a published Super Admin password is refused outside tests, with the whole remedy**', () => {
    expect(
      failure(
        {
          NODE_ENV: 'development',
          SUPER_ADMIN_PASSWORD: PUBLISHED_SUPER_ADMIN_PASSWORDS[1],
        },
        'SUPER_ADMIN_PASSWORD',
      )?.message,
    ).toBe(
      'SUPER_ADMIN_PASSWORD is one of the placeholder values PUBLISHED in this repository (services/auth-service/.env.example and .env.test), so anyone can read it. It is refused outside NODE_ENV=test. Set your own value of 12+ characters, with a lowercase letter, an uppercase letter, a digit and a symbol, in services/auth-service/.env — the seeder applies it only when the Super Admin account is first created.',
    );
  });

  it('**a Super Admin two-step secret is base32 of 16 or more, and refused in production**', () => {
    const message =
      'SUPER_ADMIN_TOTP_SECRET must be base32 (A-Z, 2-7), at least 16 characters.';

    expect(
      failure(
        { SUPER_ADMIN_TOTP_SECRET: 'JBSWY3DPEHPK3PX' },
        'SUPER_ADMIN_TOTP_SECRET',
      )?.message,
    ).toBe(message);
    expect(
      failure(
        { SUPER_ADMIN_TOTP_SECRET: 'JBSWY3DPEHPK3PX1' },
        'SUPER_ADMIN_TOTP_SECRET',
      )?.message,
    ).toBe(message);
    expect(
      failure(
        { SUPER_ADMIN_TOTP_SECRET: 'JBSWY3DPEHPK3PXP' },
        'SUPER_ADMIN_TOTP_SECRET',
      ),
    ).toBeUndefined();
    expect(
      failure(
        { NODE_ENV: 'production', SUPER_ADMIN_TOTP_SECRET: 'JBSWY3DPEHPK3PXP' },
        'SUPER_ADMIN_TOTP_SECRET',
      )?.type,
    ).toBe('any.unknown');
  });

  it('**bounds and defaults**: Redis db and shutdown grace not negative, console audit on', () => {
    expect(failure({ REDIS_DB: -1 }, 'REDIS_DB')?.type).toBe('number.min');
    expect(failure({ SHUTDOWN_GRACE_MS: -1 }, 'SHUTDOWN_GRACE_MS')?.type).toBe(
      'number.min',
    );
    expect(
      envValidationSchema.validate(
        {},
        { allowUnknown: true, abortEarly: false },
      ).value,
    ).toMatchObject({
      REDIS_DB: 0,
      AUDIT_LOG_TO_CONSOLE: true,
      SHUTDOWN_GRACE_MS: DEFAULT_SHUTDOWN_GRACE_MS,
    });
  });
});
