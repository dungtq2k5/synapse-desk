import { isPlainAddress, maskEmail, normalizeEmail } from './email.config';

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

describe('maskEmail', () => {
  it('**masks all but the first and last characters of the local part**', () => {
    expect(maskEmail('ada@x.com')).toBe('a***a@x.com');
    expect(maskEmail('ab@x.com')).toBe('a***@x.com');
    expect(maskEmail('a@x.com')).toBe('a***@x.com');
    expect(maskEmail('@x.com')).toBe('***@x.com');
    expect(maskEmail('nodomain')).toBe('***');
  });
});
