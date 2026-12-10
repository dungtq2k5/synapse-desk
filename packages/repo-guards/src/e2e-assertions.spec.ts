import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * Every row in the services' tests asserts something a reader can see.
 * supertest's chained `.expect(404)` does check the status, but SonarCloud
 * doesn't count it as an assertion (S2699, a blocker), and a row whose only
 * check is the status says nothing about the body its title promises. So a row
 * (`it(` or `test(`) with a chained `.expect(` also calls `expect(` or an
 * `expect…(` helper such as `expectRpc`.
 *
 * The row's body is found by matching braces with strings, template literals
 * and comments skipped. A row that asserts only through a local helper whose
 * name doesn't start with `expect` would be reported; none does today.
 */
describe('every e2e row asserts, not only through supertest’s chain', () => {
  /** The `{ … }` body starting at `open`, strings and comments skipped. */
  const bodyAt = (source: string, open: number): string => {
    let depth = 0;
    for (let at = open; at < source.length; at += 1) {
      const char = source[at];
      if (char === '/' && source[at + 1] === '/') {
        at = source.indexOf('\n', at);
        if (at < 0) break;
      } else if (char === '/' && source[at + 1] === '*') {
        at = source.indexOf('*/', at + 2) + 1;
      } else if (char === "'" || char === '"' || char === '`') {
        for (at += 1; at < source.length && source[at] !== char; at += 1) {
          if (source[at] === '\\') at += 1;
        }
      } else if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(open, at + 1);
      }
    }
    throw new Error(`An unclosed row body at offset ${open}`);
  };

  /** Each row's title and body. */
  const rowsIn = (source: string): { title: string; body: string }[] =>
    [
      ...source.matchAll(
        /^\s*(?:it|test)(?:\.each\([\s\S]*?\)\s*)?\(\s*(['"`])([\s\S]*?)\1\s*,[^{]*?\{/gm,
      ),
    ].map((match) => ({
      title: match[2],
      body: bodyAt(source, (match.index ?? 0) + match[0].length - 1),
    }));

  const statusOnly = (path: string, source: string): string[] =>
    rowsIn(source)
      .filter(
        ({ body }) =>
          /\.expect\(/.test(body) && !/(?<![.\w])expect\w*\(/.test(body),
      )
      .map(({ title }) => `${path}: ${title}`);

  const corpus = (): string[] =>
    repoFiles('services').filter((path) =>
      /^services\/[^/]+\/test\/.*[.-]spec\.ts$/.test(path),
    );

  it('**1. no row’s only check is a chained `.expect(…)`**', () => {
    expect(
      readListed(corpus()).flatMap(({ path, text }) => statusOnly(path, text)),
    ).toEqual([]);
  });

  it('**2. the scan sees a status-only row, and spares one that asserts**', () => {
    const sample = [
      "it('a 404', async () => {",
      '  await agent().get(`/x/${id}`).expect(404);',
      '});',
      "it.each([['a'], ['b']])('a missing %s is 401', async (name) => {",
      "  await post({ '}': name }).expect(401); // a brace in a string: '{'",
      '});',
      "it('a 404 with its sentence', async () => {",
      '  const response = await agent().get(`/x/${id}`).expect(404);',
      "  expect(response.body.error).toBe('Not found!');",
      '});',
      "it('a refusal over gRPC', async () => {",
      '  await expectRpc(call(), 5);',
      '});',
      "test('no supertest at all', () => {",
      '  const total = 1 + 1;',
      '});',
    ].join('\n');

    expect(statusOnly('sample.ts', sample)).toEqual([
      'sample.ts: a 404',
      'sample.ts: a missing %s is 401',
    ]);
  });

  it('**3. the corpus is every service’s tests, and the rows are found**', () => {
    const files = readListed(corpus());
    expect(files.length).toBeGreaterThan(100);
    expect(files.map(({ path }) => path)).toContain(
      'services/api-gateway/test/modules/platform-organizations.e2e-spec.ts',
    );
    // A row pattern that stopped matching would pass row 1 on nothing.
    const rows = files.flatMap(({ text }) => rowsIn(text));
    // Measured 2026-12-10: 142 files, about 2,900 rows, 196 with a chain.
    expect(rows.length).toBeGreaterThan(2000);
    expect(
      rows.filter(({ body }) => /\.expect\(/.test(body)).length,
    ).toBeGreaterThan(150);
  });
});
