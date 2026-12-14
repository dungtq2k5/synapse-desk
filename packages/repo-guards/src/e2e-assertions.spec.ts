import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * Every row in the services' tests asserts something a reader can see: it
 * calls `expect(` or an `expect…(` helper such as `expectRpc`. A row that
 * only awaits something proves only that it didn't throw. `expectNoEvent`
 * resolves `false` when the event arrives, so fourteen realtime rows that
 * awaited it bare passed whatever happened. And supertest's chained
 * `.expect(404)`, which SonarCloud doesn't count (S2699, a blocker), checks
 * the status and nothing the title promises about the body.
 *
 * The row's body is its function's own: after the arrow (not a destructured
 * parameter's braces), after `function (…)`, or, for a function passed by
 * name, that function's definition in the same file. Braces are matched with
 * strings, template literals, regex literals and comments skipped. A helper
 * that asserts is named `expect…`, so a reader can see that it does.
 */
describe('every e2e row asserts something a reader can see', () => {
  /** Whether a `/` at `at` opens a regex literal rather than dividing. */
  const opensRegex = (source: string, at: number): boolean => {
    let before = at - 1;
    while (before >= 0 && /\s/.test(source[before])) before -= 1;
    return before < 0 || '(,=:[!&|?{};'.includes(source[before]);
  };

  /** The `{ … }` body starting at `open`, strings, regexes and comments skipped. */
  const bodyAt = (source: string, open: number): string => {
    let depth = 0;
    for (let at = open; at < source.length; at += 1) {
      const char = source[at];
      if (char === '/' && source[at + 1] === '/') {
        at = source.indexOf('\n', at);
        if (at < 0) break;
      } else if (char === '/' && source[at + 1] === '*') {
        at = source.indexOf('*/', at + 2) + 1;
      } else if (char === '/' && opensRegex(source, at)) {
        let inClass = false;
        for (at += 1; at < source.length; at += 1) {
          if (source[at] === '\\') at += 1;
          else if (source[at] === '[') inClass = true;
          else if (source[at] === ']') inClass = false;
          else if (source[at] === '/' && !inClass) break;
        }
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

  /** The index just past the parameter list that opens at `open`. */
  const pastParens = (source: string, open: number): number => {
    let depth = 0;
    for (let at = open; at < source.length; at += 1) {
      if (source[at] === '(') depth += 1;
      else if (source[at] === ')' && --depth === 0) return at + 1;
    }
    throw new Error(`Unclosed parameters at offset ${open}`);
  };

  /**
   * The body of the function that starts at `from`: an arrow's block (or its
   * expression, up to the row's close), a `function`'s block, or the
   * definition of a function passed by name.
   */
  const functionBody = (source: string, from: number): string => {
    const rest = source.slice(from);
    const named = /^\s*([A-Za-z_$][\w$]*)\s*[,)]/.exec(rest);
    if (named && !['async', 'function'].includes(named[1])) {
      const definition = new RegExp(
        String.raw`(?:const|let|function)\s+${named[1]}\b[^=(]*(?:=\s*)?`,
      ).exec(source);
      if (!definition) {
        throw new Error(`No definition of '${named[1]}' for a row`);
      }
      return functionBody(source, definition.index + definition[0].length);
    }
    const lead = /^\s*(?:async\s*)?(function\b[^(]*)?/.exec(rest)!;
    let at = from + lead[0].length;
    if (source[at] === '(') at = pastParens(source, at);
    else at = from + /^\s*(?:async\s*)?[A-Za-z_$][\w$]*/.exec(rest)![0].length;
    const tail = /^\s*(?::[^=]*?)?(=>)?\s*/.exec(source.slice(at))!;
    at += tail[0].length;
    return source[at] === '{'
      ? bodyAt(source, at)
      : source.slice(at, source.indexOf('\n', at) + 1 || undefined);
  };

  /** Each row's title and body. */
  const rowsIn = (source: string): { title: string; body: string }[] =>
    [
      ...source.matchAll(
        /^\s*(?:it|test)(?:\.each\([\s\S]*?\)\s*)?\(\s*(['"`])([\s\S]*?)\1\s*,/gm,
      ),
    ].map((match) => ({
      title: match[2],
      body: functionBody(source, (match.index ?? 0) + match[0].length),
    }));

  const unasserted = (path: string, source: string): string[] =>
    rowsIn(source)
      .filter(({ body }) => !/(?<![.\w])expect\w*\(/.test(body))
      .map(({ title }) => `${path}: ${title}`);

  const corpus = (): string[] =>
    repoFiles('services').filter((path) =>
      /^services\/[^/]+\/test\/.*[.-]spec\.ts$/.test(path),
    );

  it('**1. every row calls `expect(` or an `expect…(` helper**', () => {
    expect(
      readListed(corpus()).flatMap(({ path, text }) => unasserted(path, text)),
    ).toEqual([]);
  });

  it('**2. the scan reads each row’s own body, and sees a row that asserts nothing**', () => {
    const sample = [
      // Asserts nothing: a status chain, and a bare await of a helper.
      "it('a 404', async () => {",
      '  await agent().get(`/x/${id}`).expect(404);',
      '});',
      "it('silence', async () => {",
      '  const silence = noEventWithin(socket, event);',
      '  await silence;',
      '});',
      "it.each([['a'], ['b']])('a missing %s is 401', async (name) => {",
      "  await post({ '}': name }).expect(401); // a brace in a string: '{'",
      '});',
      // Asserts, each through a shape the scan once misread.
      "it.each(cases)('$name', async ({ run }) => {",
      '  expect(await run()).toBe(1);',
      '});',
      'const probe = async (name: string) => {',
      '  expect(await call(name)).toEqual(CLEAN);',
      '};',
      "it.each(methods)('%s as tenant B', probe);",
      "it('a regex with an apostrophe', async () => {",
      "  await expect(check()).rejects.toThrow(/doesn't answer/);",
      '});',
      "it('a function row', async function () {",
      '  await expectRpc(call(), 5);',
      '});',
      "it('an expression row', () => expect(total()).toBe(2));",
    ].join('\n');

    expect(unasserted('sample.ts', sample)).toEqual([
      'sample.ts: a 404',
      'sample.ts: silence',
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
    // Measured 2026-12-11: 2,925 rows.
    expect(rows.length).toBeGreaterThan(2800);
    expect(
      rows.filter(({ body }) => /\.expect\(/.test(body)).length,
    ).toBeGreaterThan(150);
  });

  /** Each `expect…` helper the tests define, with its body. */
  const expectHelpersIn = (source: string): { name: string; body: string }[] =>
    [...source.matchAll(/(?:function|const)\s+(expect[A-Z][\w$]*)\b/g)].map(
      (match) => {
        // Past its parameters (generics and an `= async` before them), then
        // the first brace: the block of a `function` or of an arrow.
        const after = (match.index ?? 0) + match[0].length;
        const open = pastParens(source, source.indexOf('(', after));
        return {
          name: match[1],
          body: bodyAt(source, source.indexOf('{', open)),
        };
      },
    );

  const helperCorpus = (): string[] => [
    ...corpus(),
    ...repoFiles('services').filter((path) =>
      /^services\/[^/]+\/test\/.*\.ts$/.test(path),
    ),
    ...repoFiles('packages/testing/src').filter((path) => path.endsWith('.ts')),
  ];

  it('**4. a helper named `expect…` asserts**, so naming one is a promise the scan can trust', () => {
    // `expectNoEvent` resolved a boolean and asserted nothing, so a row that
    // awaited it bare looked checked. It is `noEventWithin` now.
    expect(
      readListed([...new Set(helperCorpus())]).flatMap(({ path, text }) =>
        expectHelpersIn(text)
          .filter(({ body }) => !/(?<![.\w])expect\w*\(/.test(body))
          .map(({ name }) => `${path}: ${name}`),
      ),
    ).toEqual([]);
  });

  it('**5. that scan sees a helper that only resolves, and the real ones**', () => {
    const sample = [
      'export function expectQuiet(socket: S): Promise<boolean> {',
      '  return new Promise((resolve) => setTimeout(() => resolve(true), 5));',
      '}',
      'const expectSaved = async (id: string) => {',
      '  expect(await find(id)).not.toBeNull();',
      '};',
      'async function expectPlanLimit(p: Promise<unknown>) {',
      '  await expectRpc(p, 8);',
      '}',
    ].join('\n');

    expect(
      expectHelpersIn(sample)
        .filter(({ body }) => !/(?<![.\w])expect\w*\(/.test(body))
        .map(({ name }) => name),
    ).toEqual(['expectQuiet']);
    // The real helpers are found, so row 4 is not passing on nothing.
    const found = readListed([...new Set(helperCorpus())]).flatMap(({ text }) =>
      expectHelpersIn(text).map(({ name }) => name),
    );
    expect(found).toEqual(
      expect.arrayContaining([
        'expectRpc',
        'expectShutdownOrder',
        'expectRefused',
      ]),
    );
  });
});
