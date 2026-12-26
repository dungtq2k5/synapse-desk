import { status } from '@grpc/grpc-js';
import { MAX_PASSWORD_ACCOUNTS_PER_ADDRESS } from '@synapsedesk/contracts';
import { BACKUP_CODE_ALPHABET } from '../configs/app.config';
import {
  ACCOUNT_CAP_MESSAGE,
  atAccountCap,
  refuseOverAccountCap,
} from './account-cap';
import {
  generateBackupCode,
  generateBackupCodes,
  normalizeBackupCode,
} from './backup-codes';
import { addDays, addMinutes } from './dates';
import { decryptSecret, encryptSecret } from './secrets';

describe('two-step secrets at rest', () => {
  it('**round-trips under the same master key, as iv:tag:ciphertext with a fresh 96-bit iv**', () => {
    const one = encryptSecret('JBSWY3DPEHPK3PXP', 'master');
    const two = encryptSecret('JBSWY3DPEHPK3PXP', 'master');

    expect(decryptSecret(one, 'master')).toBe('JBSWY3DPEHPK3PXP');
    const [iv, tag, body] = one.split(':');
    expect(iv).toHaveLength(24);
    expect(tag).toHaveLength(32);
    expect(body.length).toBeGreaterThan(0);
    expect(one).not.toBe(two);
  });

  it('**refuses a shortened authentication tag**, which is easier to forge', () => {
    const [iv, tag, text] = encryptSecret('secret', 'master').split(':');

    expect(() =>
      decryptSecret([iv, tag.slice(0, 8), text].join(':'), 'master'),
    ).toThrow();
  });

  it('**another master key, or a tampered ciphertext, fails to decrypt**', () => {
    const sealed = encryptSecret('secret', 'master');
    const [iv, tag, body] = sealed.split(':');
    const flipped = `${iv}:${tag}:${body.slice(0, -1)}${body.endsWith('0') ? '1' : '0'}`;

    expect(() => decryptSecret(sealed, 'other')).toThrow();
    expect(() => decryptSecret(flipped, 'master')).toThrow();
  });

  it('**a value missing a part is refused as malformed**', () => {
    for (const value of ['', 'aa', 'aa:bb', 'aa::cc', ':bb:cc']) {
      expect(() => decryptSecret(value, 'master')).toThrow(
        'Malformed encrypted secret',
      );
    }
  });
});

describe('backup codes', () => {
  it('**are ten characters from the unambiguous alphabet, shown as five-dash-five**', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateBackupCode();
      expect(code).toMatch(/^[^-]{5}-[^-]{5}$/);
      for (const char of code.replace('-', ''))
        expect(BACKUP_CODE_ALPHABET).toContain(char);
    }
  });

  it('**a set has the count asked for, with no repeats**', () => {
    const codes = generateBackupCodes(10);

    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
  });

  it('a typed code is read without spaces, case or dashes', () => {
    expect(normalizeBackupCode('  abcde-fghjk \n')).toBe('ABCDEFGHJK');
    expect(normalizeBackupCode('ab-cd-e')).toBe('ABCDE');
  });
});

describe('date steps', () => {
  it('adds whole days and minutes', () => {
    const from = new Date('2026-03-01T00:00:00Z');

    expect(addDays(from, 2)).toEqual(new Date('2026-03-03T00:00:00Z'));
    expect(addMinutes(from, 90)).toEqual(new Date('2026-03-01T01:30:00Z'));
  });
});

describe('the password-account cap per address', () => {
  const tx = (count: number) => {
    const executeRaw = jest.fn().mockResolvedValue(1);
    const userCount = jest.fn().mockResolvedValue(count);
    return {
      tx: { $executeRaw: executeRaw, user: { count: userCount } } as never,
      executeRaw,
      userCount,
    };
  };

  it('**counts live accounts with a password at that address, under a lock on the address**', async () => {
    const fake = tx(0);

    await atAccountCap(fake.tx, 'a@b.com');

    expect(fake.executeRaw).toHaveBeenCalledTimes(1);
    expect(fake.executeRaw.mock.calls[0].slice(1)).toEqual([
      'account-cap:a@b.com',
    ]);
    expect(fake.userCount).toHaveBeenCalledWith({
      where: { email: 'a@b.com', deletedAt: null, passwordHash: { not: null } },
    });
  });

  it('**is at the cap from the cap on, and refuses there, by name**', async () => {
    await expect(
      atAccountCap(tx(MAX_PASSWORD_ACCOUNTS_PER_ADDRESS - 1).tx, 'a'),
    ).resolves.toBe(false);
    await expect(
      atAccountCap(tx(MAX_PASSWORD_ACCOUNTS_PER_ADDRESS).tx, 'a'),
    ).resolves.toBe(true);
    await expect(
      refuseOverAccountCap(tx(MAX_PASSWORD_ACCOUNTS_PER_ADDRESS).tx, 'a'),
    ).rejects.toMatchObject({
      error: { code: status.FAILED_PRECONDITION, message: ACCOUNT_CAP_MESSAGE },
    });
    await expect(refuseOverAccountCap(tx(0).tx, 'a')).resolves.toBeUndefined();
    expect(ACCOUNT_CAP_MESSAGE).toBe(
      `This address already has ${MAX_PASSWORD_ACCOUNTS_PER_ADDRESS} accounts with a password, the most one address can have, so another can't be added.`,
    );
  });
});
