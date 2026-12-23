import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * No web component shows an error's own text unless the server answered:
 * offline, that text is the browser's "Failed to fetch". `serverMessage` in
 * client-logic is the one reading of a failure into words.
 *
 * What it reads for is the shape every such site had: a test for any `Error`,
 * then its `message`.
 */
describe('a failure’s words come from serverMessage', () => {
  const RAW = /(\w+) instanceof Error\s*\?\s*\1\.message/;

  it('finds an error’s raw text, over one line or several', () => {
    expect(RAW.test("x instanceof Error ? x.message : 'Oops'")).toBe(true);
    expect(RAW.test('x instanceof Error\n  ? x.message\n  : null')).toBe(true);
    expect(RAW.test('x instanceof ApiError ? x.message : null')).toBe(false);
  });

  it('no web component does', () => {
    const files = repoFiles(
      'apps/web/src/components/**/*.ts',
      'apps/web/src/components/**/*.tsx',
    ).filter((file) => !file.includes('.spec.'));

    expect(
      readListed(files)
        .filter(({ text }) => RAW.test(text))
        .map(({ path }) => path),
    ).toEqual([]);
    // A floor, so a glob that stops matching can't pass by reading nothing.
    expect(files.length).toBeGreaterThan(100);
  });
});
