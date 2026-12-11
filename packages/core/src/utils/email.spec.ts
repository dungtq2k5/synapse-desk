import {
  extractEmailAddress,
  extractEmailDomain,
  extractEmailLocalPart,
} from './email';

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

describe('the sender in a From header', () => {
  it.each([
    [
      'a display name and its address',
      '"Support" <Maya@Acme.test>',
      'maya@acme.test',
    ],
    ['a bare address', 'Maya@Acme.test', 'maya@acme.test'],
    ['an address in brackets alone', '<maya@acme.test>', 'maya@acme.test'],
    [
      'an encoded word before the brackets',
      '=?UTF-8?B?U3VwcG9ydA==?= <maya@acme.test>',
      'maya@acme.test',
    ],
    // The spoofs: an address inside a quoted name or a comment is not the mailbox.
    [
      'brackets inside a quoted display name',
      '"Victim <victim@acme.test>" <attacker@evil.example>',
      'attacker@evil.example',
    ],
    [
      'an escaped quote inside the name',
      '"a \\" <victim@acme.test>" <attacker@evil.example>',
      'attacker@evil.example',
    ],
    [
      'brackets in a trailing comment',
      '<attacker@evil.example> (x <victim@acme.test>)',
      'attacker@evil.example',
    ],
    [
      'brackets in a nested comment',
      '(a (b <victim@acme.test>)) <attacker@evil.example>',
      'attacker@evil.example',
    ],
  ])('reads %s', (_shape, header, address) => {
    expect(extractEmailAddress(header)).toBe(address);
  });

  it.each([
    ['two bracketed addresses', '<victim@acme.test> <attacker@evil.example>'],
    ['an address list', 'victim@acme.test, attacker@evil.example'],
    ['a group', 'team: victim@acme.test;'],
    ['a group written without spaces', 'team:victim@acme.test;'],
    ['a name beside an address with no brackets', 'Maya maya@acme.test'],
    ['an unclosed bracket', 'Maya <maya@acme.test'],
    ['an unclosed comment', '(x <victim@acme.test>'],
    ['a quoted local part', '"x@acme.test@"@evil.example'],
    ['no address', 'Support'],
    ['empty brackets', '<>'],
    ['brackets with no local part', 'Maya <@acme.test>'],
    ['brackets with no domain', 'Maya <maya@>'],
    ['nothing', ''],
  ])('names no sender for %s', (_shape, header) => {
    expect(extractEmailAddress(header)).toBeNull();
  });
});
