import { randomBytes, scryptSync } from 'node:crypto';
import { status } from '@grpc/grpc-js';
import { sha256Hex } from '@synapsedesk/nest-common';
import {
  generateNumericCode,
  generateSecureToken,
  hashCode,
  hashToken,
  verifyCode,
} from './crypto';
import {
  generateUniqueOrganizationSlug,
  maskEmail,
  parseOrganizationSlug,
  suffixedSlug,
} from './text';

describe('codes and tokens', () => {
  it('**a numeric code is exactly its length in digits**', () => {
    for (const length of [1, 6, 8])
      expect(generateNumericCode(length)).toMatch(
        new RegExp(`^\\d{${length}}$`),
      );
    expect(generateNumericCode(0)).toBe('');
  });

  it('a token is URL-safe base64 of its bytes, and hashes to its SHA-256', () => {
    expect(generateSecureToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateSecureToken(3)).toMatch(/^[A-Za-z0-9_-]{4}$/);
    expect(hashToken('abc')).toBe(sha256Hex('abc'));
  });
});

describe('verifying a stored code hash', () => {
  /** A stored hash with the parameters given, as `hashCode` writes them. */
  const stored = (code: string, N: number, r: number, p: number) => {
    const salt = randomBytes(16);
    const key = scryptSync(code, salt, 32, { N, r, p });
    return [
      'scrypt',
      `N=${N},r=${r},p=${p}`,
      salt.toString('base64url'),
      key.toString('base64url'),
    ].join('$');
  };

  it('**verifies with the stored parameters, including multi-digit ones**', async () => {
    await expect(
      verifyCode('123456', stored('123456', 1024, 10, 1)),
    ).resolves.toBe(true);
    await expect(
      verifyCode('123456', stored('123456', 1024, 1, 12)),
    ).resolves.toBe(true);
    await expect(
      verifyCode('654321', stored('123456', 1024, 10, 1)),
    ).resolves.toBe(false);
    await expect(verifyCode('123456', await hashCode('123456'))).resolves.toBe(
      true,
    );
  });

  it('**refuses a hash missing a part, or with an empty salt or key**', async () => {
    const [prefix, params, salt, key] = stored('1', 1024, 8, 1).split('$');

    for (const value of [
      `${prefix}$${params}$${salt}`,
      `${prefix}$$${salt}$${key}`,
      `${prefix}$${params}$$${key}`,
      `${prefix}$${params}$${salt}$`,
    ]) {
      await expect(verifyCode('1', value)).resolves.toBe(false);
    }
  });

  it('**refuses parameters that are not exactly N, r and p**', async () => {
    const [prefix, , salt, key] = stored('1', 1024, 8, 1).split('$');

    for (const params of [
      'xN=1024,r=8,p=1',
      'N=1024,r=8,p=1x',
      'N=1024,r=8',
      'N=3,r=8,p=1',
    ]) {
      await expect(
        verifyCode('1', [prefix, params, salt, key].join('$')),
      ).resolves.toBe(false);
    }
  });

  it('**reads the old bare SHA-256 format, and only exactly 64 hex characters of it**', async () => {
    const legacy = sha256Hex('123456');

    await expect(verifyCode('123456', legacy)).resolves.toBe(true);
    await expect(verifyCode('123456', `x${legacy}`)).resolves.toBe(false);
    await expect(verifyCode('123456', `${legacy}0`)).resolves.toBe(false);
    await expect(verifyCode('123456', '')).resolves.toBe(false);
  });
});

describe('slugs and masked addresses', () => {
  it('**a slug from an email is its domain, lowercased, with runs of other characters as one hyphen**', () => {
    expect(generateUniqueOrganizationSlug('ada@My_Company..co.UK')).toBe(
      'my-company-co-uk',
    );
    expect(() => generateUniqueOrganizationSlug('no-at-sign')).toThrow(
      'Invalid email domain',
    );
  });

  it('**a suffixed slug stays within 100 characters, with one hyphen before the suffix**', () => {
    expect(suffixedSlug('acme', 'x1')).toBe('acme-x1');
    const long = suffixedSlug('a'.repeat(120), 'x1');
    expect(long).toHaveLength(100);
    expect(long.endsWith('a-x1')).toBe(true);
    expect(suffixedSlug(`${'a'.repeat(96)}-b`, 'x1')).toBe(
      `${'a'.repeat(96)}-x1`,
    );
  });

  it('**a requested slug is trimmed and lowercased, or refused**', () => {
    expect(parseOrganizationSlug('  Acme-Co ')).toBe('acme-co');
    for (const bad of ['a--b', '-a', 'a b', '']) {
      expect(() => parseOrganizationSlug(bad)).toThrow(
        expect.objectContaining({
          error: {
            code: status.INVALID_ARGUMENT,
            message:
              'Slug may contain only lowercase letters, numbers and single hyphens',
          },
        }),
      );
    }
  });

  it('**masks all but the first and last characters of the local part**', () => {
    expect(maskEmail('ada@x.com')).toBe('a***a@x.com');
    expect(maskEmail('ab@x.com')).toBe('a***@x.com');
    expect(maskEmail('a@x.com')).toBe('a***@x.com');
    expect(maskEmail('@x.com')).toBe('***@x.com');
    expect(maskEmail('nodomain')).toBe('***');
  });
});
