import { extractEmailDomain, extractEmailLocalPart } from './email';

describe('reading an address apart', () => {
  it('finds the domain, or null when there is none', () => {
    expect(extractEmailDomain('maya@northwind.health')).toBe(
      'northwind.health',
    );
    for (const malformed of ['', 'nope']) {
      expect(extractEmailDomain(malformed)).toBeNull();
    }
  });

  it('finds the local part, or null rather than the whole string', () => {
    expect(extractEmailLocalPart('maya@northwind.health')).toBe('maya');
    // The inline `split('@')[0]` this replaced returned 'nope' here, and a
    // value that is not an address became somebody's name.
    expect(extractEmailLocalPart('nope')).toBeNull();
    expect(extractEmailLocalPart('')).toBeNull();
  });

  it('reads neither part from an address that is not plain', () => {
    // `"x@acme.com@"@evil.example` is an evil.example mailbox; split on its
    // first `@` it read as acme.com, the domain a tenant trusts.
    for (const address of [
      '"x@acme.com@"@evil.example',
      '"maya"@acme.com',
      'a@b@acme.com',
    ]) {
      expect(extractEmailDomain(address)).toBeNull();
      expect(extractEmailLocalPart(address)).toBeNull();
    }
  });

  it('keeps an internationalized address and its case as given', () => {
    expect(extractEmailDomain('nguyễn@Ví-Dụ.vn')).toBe('Ví-Dụ.vn');
    expect(extractEmailLocalPart('Maya@acme.com')).toBe('Maya');
  });
});
