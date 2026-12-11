import { envValidationSchema } from './env.validation';

/** The env rules a boot depends on, each refused with its own reason. */
describe('the notification-service env rules', () => {
  const failure = (overrides: Record<string, unknown>, key: string) =>
    envValidationSchema
      .validate(overrides, { allowUnknown: true, abortEarly: false })
      .error?.details.find((detail) => detail.path[0] === key);

  it('**refuses a Resend key without its prefix**, saying so', () => {
    expect(
      failure({ RESEND_API_KEY: 'sk_live' }, 'RESEND_API_KEY')?.message,
    ).toBe('RESEND_API_KEY must start with re_');
    expect(
      failure({ RESEND_API_KEY: 're_abc' }, 'RESEND_API_KEY'),
    ).toBeUndefined();
    // The prefix, not merely somewhere in the key.
    expect(
      failure({ RESEND_API_KEY: 'sk_re_abc' }, 'RESEND_API_KEY'),
    ).toBeDefined();
  });

  it('accepts blank Twilio settings: SMS is then off', () => {
    for (const key of [
      'TWILIO_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_AUTH_PHONE',
    ]) {
      expect(failure({ [key]: '' }, key)).toBeUndefined();
    }
  });

  it('**refuses a web URL that is not a URI and a support address that is not an email**', () => {
    expect(failure({ APP_WEB_URL: 'app' }, 'APP_WEB_URL')?.type).toBe(
      'string.uri',
    );
    expect(failure({ SUPPORT_EMAIL: 'support' }, 'SUPPORT_EMAIL')?.type).toBe(
      'string.email',
    );
  });

  it('**refuses a negative shutdown grace**', () => {
    expect(failure({ SHUTDOWN_GRACE_MS: -1 }, 'SHUTDOWN_GRACE_MS')?.type).toBe(
      'number.min',
    );
    expect(
      failure({ SHUTDOWN_GRACE_MS: 0 }, 'SHUTDOWN_GRACE_MS'),
    ).toBeUndefined();
  });

  it('writes audit records to the console unless told not to', () => {
    expect(
      envValidationSchema.validate(
        {},
        { allowUnknown: true, abortEarly: false },
      ).value.AUDIT_LOG_TO_CONSOLE,
    ).toBe(true);
  });
});
