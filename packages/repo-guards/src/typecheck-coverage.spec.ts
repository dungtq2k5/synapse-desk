import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * Every directory holding TypeScript is claimed by a typecheck.
 *
 * **Twice in three phases a new top-level directory landed outside the root
 * `tsconfig.json` include** — `scripts/seed-demo` (a wrong enum member became
 * `undefined` at runtime and wrote 200 rows with the column default), then
 * `test/system` (1,798 lines no aggregate command compiled). Both fixes were
 * patches: one more path in the list. This is the rule the patches were
 * standing in for — the fourth directory fails here on arrival, not three
 * phases later.
 *
 * `ts-jest` and `tsx` do not close the gap: both transpile per file and
 * typecheck no program, so a green test run says nothing about the types of
 * what it ran.
 */
describe('every TypeScript directory is inside a typecheck', () => {
  const REPO_ROOT = join(__dirname, '../../..');

  /**
   * Directories deliberately OUTSIDE the root program, each with its reason.
   *
   * **Named, never pattern-matched** — the `TWINLESS` / `NON_BROWSER_HEADERS`
   * shape. A scan that is red on arrival gets weakened to green by whoever
   * runs it next; a named exemption has to be argued for, and test 3 deletes
   * it the moment the directory it names stops holding TypeScript.
   */
  const OUTSIDE_ROOT_PROGRAM: Readonly<Record<string, string>> = {
    apps:
      'each client has its own tsconfig (Next.js sets its compiler options), ' +
      "and is typechecked by its workspace's own `typecheck` task",
    'jest.config.base.ts':
      "tooling config, excluded by the root tsconfig's own header: jest " +
      'evaluates it as ESM with an explicit .ts import extension, which tsc ' +
      'rejects (TS5097) unless a flag that would break `nest build` is set',
    'jest.vm-modules.ts':
      'tooling beside `jest.config.base.ts`, imported only by the Jest configs ' +
      'with the same explicit .ts extension, and left out of the root program ' +
      'for the same reason',
  };

  /**
   * The corpus: tracked and untracked-but-not-ignored `.ts` files.
   *
   * `--cached --others --exclude-standard` is the corpus correction applied
   * from the start rather than retrofitted: the index alone misses a directory
   * added and not yet staged, which is precisely when a new one appears. And
   * `git` rather than a filesystem walk because `.gitignore` already excludes
   * `dist`, `node_modules`, `.venv` and the generated clients — a hand-rolled
   * walk would re-encode all of it and drift.
   */
  const sourceFiles = (): string[] =>
    repoFiles('*.ts')
      // Declaration files describe someone else's program.
      .filter((file) => !file.endsWith('.d.ts'));

  /**
   * Top-level directory of a repo-relative path — or the filename itself for a
   * root-level file, which is what lets `jest.config.base.ts` be exempted by
   * name.
   *
   * **Top-level is also this rule's honest scope.** Both directories that
   * motivated it were NEW top-level trees; a file dodging the globs INSIDE a
   * claimed top — `services/x/jest.config.ts` sits outside `services/x/src` and
   * `services/x/test` — passes here. That is the per-file version of the problem
   * and a different, much noisier rule.
   */
  const topOf = (file: string): string => file.split('/')[0];

  /**
   * The include globs, reduced to the top-level directories they claim.
   *
   * Parsed from the file rather than re-declared, so this test cannot agree
   * with a stale copy of the thing it guards.
   */
  const claimedTops = (): Set<string> => {
    // **TypeScript's own JSONC parser, not a comment-strip.** The first version
    // stripped comments by regex before `JSON.parse` — and the block-comment
    // pattern ate the GLOBS: `"services/*/src/**/*"` contains `/*` and `*/`, so the
    // include list came back as `apps*` and this test failed every directory at
    // once. A comment-stripper cannot be pointed at a file whose strings
    // contain comment delimiters, and tsconfig globs always do.
    const { config, error } = ts.parseConfigFileTextToJson(
      'tsconfig.json',
      readFileSync(join(REPO_ROOT, 'tsconfig.json'), 'utf8'),
    );

    if (error)
      throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));

    const include = (config as { include: string[] }).include;

    return new Set(include.map((glob) => glob.split('/')[0]));
  };

  it('1. **every top-level directory with `.ts` is claimed or named**', () => {
    const claimed = claimedTops();
    const seen = new Map<string, string>();

    for (const file of sourceFiles()) {
      const top = topOf(file);
      if (!seen.has(top)) seen.set(top, file);
    }

    const unclaimed = [...seen.entries()]
      .filter(([top]) => !claimed.has(top) && !(top in OUTSIDE_ROOT_PROGRAM))
      .map(([top, example]) => `${top}/ (e.g. ${example})`);

    expect(unclaimed).toEqual([]);
  });

  it('2. **the corpus and the include are both populated** — controls', () => {
    // A scan over zero files is indistinguishable from a clean repo, and an
    // include list that failed to parse would claim nothing and fail test 1
    // for every directory at once — this is what tells those two apart.
    const files = sourceFiles();
    const claimed = claimedTops();

    expect(files.length).toBeGreaterThan(500);
    expect(claimed.has('services')).toBe(true);
    expect(claimed.has('test')).toBe(true);
    // And the pattern finds the two directories that motivated the rule.
    expect(files.some((file) => file.startsWith('scripts/seed-demo/'))).toBe(
      true,
    );
    expect(files.some((file) => file.startsWith('test/system/'))).toBe(true);
  });

  it('3. **every exemption still exists** — the carve-out honesty check', () => {
    // An entry for a directory that no longer holds TypeScript is a hole
    // waiting for a new directory to wander into. `stripe-signature`'s rule:
    // an exemption is a decision somebody wrote down, and a decision about
    // nothing should be deleted.
    const tops = new Set(sourceFiles().map(topOf));

    expect(
      Object.keys(OUTSIDE_ROOT_PROGRAM).filter((top) => !tops.has(top)),
    ).toEqual([]);
  });
});
