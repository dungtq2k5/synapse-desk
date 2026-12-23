import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * No app writes its own rule for which URLs become links: `isLinkable` in
 * client-logic is the one. A copy that drifts wider opens a `javascript:` link
 * a person or the AI wrote.
 *
 * What it reads for is the pattern itself: a regular expression naming both
 * `https?:` and `mailto:`.
 */
describe('one rule says which URLs become links', () => {
  const PATTERN = /\/[^/\n]*(?:https\?:[^/\n]*mailto:|mailto:[^/\n]*https\?:)/;

  /** Still on its own copy: remove the line once it calls `isLinkable`. */
  const NOT_YET = ['apps/mobile/src/components/markdown.tsx'];

  it('finds the pattern, in either order, and nothing else', () => {
    expect(PATTERN.test('const A = /^(https?:|mailto:)/i;')).toBe(true);
    expect(PATTERN.test('const B = /^(mailto:|https?:)/;')).toBe(true);
    expect(PATTERN.test("href='mailto:help@example.com'")).toBe(false);
    expect(PATTERN.test('/^https?:/')).toBe(false);
  });

  it('**no app has a pattern of its own**', () => {
    const files = repoFiles('apps').filter((path) =>
      /^apps\/[^/]+\/src\/.*\.tsx?$/.test(path),
    );

    expect(
      readListed(files)
        .filter(({ text }) => PATTERN.test(text))
        .map(({ path }) => path),
    ).toEqual(NOT_YET);
    // A floor, so a glob that stops matching can't pass by reading nothing.
    expect(files.length).toBeGreaterThan(300);
  });
});
