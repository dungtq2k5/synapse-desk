import {
  isStorageObjectPath,
  organizationIdFromObjectPath,
} from './storage.contract';

describe('organizationIdFromObjectPath', () => {
  it('reads the tenant from the first segment of one of our paths', () => {
    expect(
      organizationIdFromObjectPath('organizations/org-42/attachments/a.pdf'),
    ).toBe('org-42');
    expect(isStorageObjectPath('organizations/org-42/avatars/u.png')).toBe(
      true,
    );
  });

  it('finds no tenant in anything else, so the tenant check refuses it', () => {
    for (const other of [
      'https://example.com/organizations/org-42/a.pdf',
      'xorganizations/org-42/a.pdf',
      'organizations//a.pdf',
      'organizations/org-42',
      'users/u1/a.png',
    ]) {
      expect(organizationIdFromObjectPath(other)).toBeNull();
      expect(isStorageObjectPath(other)).toBe(false);
    }
  });
});
