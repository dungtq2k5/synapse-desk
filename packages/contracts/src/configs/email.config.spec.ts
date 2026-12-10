import { isPlainAddress, normalizeEmail } from './email.config';

describe('normalizeEmail', () => {
  it('trims and lowercases, so every entry point stores one spelling', () => {
    expect(normalizeEmail('  John@Acme.COM \n')).toBe('john@acme.com');
  });
});

describe('isPlainAddress', () => {
  it.each([
    'maya@acme.com',
    'Maya.Chen@Acme.COM',
    'nguyễn@ví-dụ.vn',
    'first+tag@mail.acme.com',
  ])('takes %s', (address) => {
    expect(isPlainAddress(address)).toBe(true);
  });

  it.each([
    // A quoted local part holding an `@`: evil.example's mailbox, read as
    // acme.com by a first-`@` split.
    '"x@acme.com@"@evil.example',
    '"x@acme.com"@evil.example',
    '"maya"@acme.com',
    'a@b@acme.com',
    'nope',
    '',
  ])('refuses %j', (address) => {
    expect(isPlainAddress(address)).toBe(false);
  });
});
