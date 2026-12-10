import { normalizeEmail } from './email.config';

describe('normalizeEmail', () => {
  it('trims and lowercases, so every entry point stores one spelling', () => {
    expect(normalizeEmail('  John@Acme.COM \n')).toBe('john@acme.com');
  });
});
