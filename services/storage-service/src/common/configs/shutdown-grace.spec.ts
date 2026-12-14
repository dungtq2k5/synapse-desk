import { DEFAULT_SHUTDOWN_GRACE_MS } from '@synapsedesk/nest-common';
import { envValidationSchema } from './env.validation';

describe('SHUTDOWN_GRACE_MS', () => {
  const graceOf = (value?: unknown) =>
    envValidationSchema.validate(
      value === undefined ? {} : { SHUTDOWN_GRACE_MS: value },
      { allowUnknown: true, abortEarly: false },
    );
  const failure = (value: unknown) =>
    graceOf(value).error?.details.find((d) => d.path[0] === 'SHUTDOWN_GRACE_MS')
      ?.type;

  it('defaults when absent, and takes zero', () => {
    expect(graceOf().value.SHUTDOWN_GRACE_MS).toBe(DEFAULT_SHUTDOWN_GRACE_MS);
    expect(failure(0)).toBeUndefined();
  });

  it('refuses a negative or fractional grace', () => {
    expect(failure(-1)).toBe('number.min');
    expect(failure(1.5)).toBe('number.integer');
  });
});
