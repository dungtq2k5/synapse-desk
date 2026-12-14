import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * No two doc comments in a row: a docblock belongs to the declaration right
 * under it.
 *
 * Code inserted between a docblock and its declaration leaves the docblock on
 * the new code, and the declaration it described with whatever comes next. The
 * hover then shows one thing's documentation on another, and nothing fails.
 * Two blocks in a row is that fault's mechanical trace, so it is the one this
 * reads: a block whose `*` `/` is followed, past whitespace only, by `/**`.
 *
 * A file's opening block is a header, not a declaration's, so a header followed
 * by the first declaration's docblock is allowed. A header is a block with
 * nothing before it but imports, `export … from`, directives and comments.
 */
describe('a doc comment sits on the declaration it describes', () => {
  /** A block's end, then only whitespace, then another block's start. */
  const PAIR = /\*\/[ \t]*\r?\n\s*\/\*\*/g;

  /** Imports, re-exports, directives and comments: what may precede a header. */
  const PREAMBLE = [
    /\/\*[\s\S]*?\*\//g,
    /\/\/[^\n]*/g,
    /\bimport\b[\s\S]*?(?:from\s*)?['"][^'"\n]+['"]\s*;?/g,
    /\bexport\s*(?:\*|\{[\s\S]*?\})\s*from\s*['"][^'"\n]+['"]\s*;?/g,
    /['"]use (?:client|server)['"]\s*;?/g,
  ];

  const isHeader = (before: string): boolean =>
    PREAMBLE.reduce(
      (rest, pattern) => rest.replace(pattern, ''),
      before,
    ).trim() === '';

  /** Each pair's line: the line of the first block's end. */
  const pairsIn = (source: string): number[] =>
    [...source.matchAll(PAIR)].flatMap((match) => {
      const firstStart = source.lastIndexOf('/**', match.index);
      return isHeader(source.slice(0, firstStart))
        ? []
        : [source.slice(0, match.index).split('\n').length];
    });

  it('finds two blocks in a row, and nothing where a declaration or a header separates them', () => {
    expect(
      pairsIn(
        'const a = 1;\n\n/** Stranded. */\n/** Its own. */\nfunction f() {}\n',
      ),
    ).toEqual([3]);
    expect(
      pairsIn(
        'class A {\n  /**\n   * Stranded.\n   */\n\n  /** Its own. */\n  m() {}\n}\n',
      ),
    ).toEqual([4]);
    expect(
      pairsIn('/** One. */\nconst a = 1;\n/** Two. */\nconst b = 2;\n'),
    ).toEqual([]);
    expect(
      pairsIn('/** The file. */\n\n/** The first. */\nexport const a = 1;\n'),
    ).toEqual([]);
    expect(
      pairsIn(
        "'use client';\nimport { a } from 'a';\nimport {\n  b,\n} from 'b';\n// a note\n\n/** The file. */\n/** The first. */\nexport const c = a + b;\n",
      ),
    ).toEqual([]);
  });

  it('no source file in services, packages, apps or test has two doc comments in a row', () => {
    const files = repoFiles(
      'apps/**/*.ts',
      'apps/**/*.tsx',
      'services/**/*.ts',
      'packages/**/*.ts',
      'packages/**/*.mjs',
      'packages/**/*.cjs',
      'test/**/*.ts',
      'test/**/*.mjs',
      'test/**/*.cjs',
      'test/**/*.js',
    ).filter((file) => !file.includes('/generated/'));

    const found = readListed(files).flatMap(({ path, text }) =>
      pairsIn(text).map((line) => `${path}:${line}`),
    );

    expect(found).toEqual([]);
    // A floor, so a glob that stops matching can't pass by reading nothing.
    expect(files.length).toBeGreaterThan(2000);
  });
});
