import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * No `as <vocabulary type>` in the code: a value is narrowed with `asMember`
 * (an unknown one is an error) or an `isX` guard (an unknown one is expected),
 * never asserted.
 *
 * **The vocabulary is read from contracts' own source**, not listed here:
 * every `export enum`, and every `export type` whose right-hand side is a
 * union of string literals or of other names, an indexed `typeof` of a const
 * list, a `keyof typeof`, a template literal or an `Uppercase<…>`. A new type
 * written in one of those shapes is covered the day it lands; row 4 holds the
 * derivation to names it must find.
 *
 * Specs are out of scope: a spec feeds out-of-vocabulary values on purpose.
 */
describe('no cast to a vocabulary type', () => {
  /** A vocabulary type's name, from one contracts source file. */
  const vocabularyNames = (source: string): string[] => [
    ...[...source.matchAll(/^export (?:const )?enum (\w+)/gm)].map(
      ([, name]) => name,
    ),
    ...[...source.matchAll(/^export type (\w+)(?:<[^>]*>)?\s*=\s*([^;]*);/gms)]
      .filter(([, , rhs]) => {
        const right = rhs.trim();
        if (right.startsWith('{')) return false;
        return (
          /^(\|?\s*'[^']*'\s*)+$/.test(right) ||
          /\(typeof \w+\)\[(number|keyof typeof \w+)\]/.test(right) ||
          right.startsWith('keyof typeof') ||
          right.startsWith('`') ||
          right.startsWith('Uppercase<') ||
          (/\|/.test(right) &&
            /^(\|?\s*(\w+|`[^`]*`|'[^']*')\s*)+$/.test(right))
        );
      })
      .map(([, name]) => name),
  ];

  const names = (): Set<string> =>
    new Set(
      readListed(
        repoFiles('packages/contracts/src').filter(
          (path) => path.endsWith('.ts') && !path.endsWith('.spec.ts'),
        ),
      ).flatMap(({ text }) => vocabularyNames(text)),
    );

  /**
   * The casts that stay, by exact text, each with its reason.
   *
   * - `toUpperCase()`'s type is `string`: this line IS the runtime definition
   *   of `Uppercase<PlanLimitDimension>`.
   * - `Object.keys` is typed `string[]`, and the keys of a total
   *   `Record<Vocabulary, …>` are exactly the vocabulary; listing them from
   *   the value list instead could reorder what the UI renders.
   */
  const ALLOWED = new Set([
    'packages/contracts/src/configs/billing.config.ts: dimension.toUpperCase() as OverLimitDimension',
    'apps/web/src/lib/platform.ts: Object.keys(JOB_SERVICE) as ScheduledJobName[]',
    'packages/client-logic/src/notifications.ts: Object.keys(NOTIFICATION_TYPE_DISPLAY) as NotificationType[]',
  ]);

  /** A line that is a comment or an import/export specifier, never a cast. */
  const NOT_CODE =
    /^\s*(\/\/|\*|\/\*|import\b|export \{|\}\s*from\b|(type\s+)?\w+\s+as\s+\w+,?\s*$)/;

  const castsIn = (
    path: string,
    text: string,
    vocabulary: ReadonlySet<string>,
  ): string[] => {
    const cast = new RegExp(
      `(\\b[\\w.]+(?:\\([^()]*\\))?\\s+)?\\bas\\s+(?:readonly\\s+)?(${[...vocabulary].join('|')})\\b(\\[\\])?`,
      'g',
    );
    return text
      .split('\n')
      .filter((line) => !NOT_CODE.test(line))
      .flatMap((line) =>
        [...line.matchAll(cast)].map(([found]) => `${path}: ${found.trim()}`),
      );
  };

  const corpus = (): string[] =>
    repoFiles('services', 'packages', 'apps/web/src', 'apps/mobile/src').filter(
      (path) =>
        /^(services|packages)\/[^/]+\/src\/|^apps\/(web|mobile)\/src\//.test(
          path,
        ) &&
        /\.tsx?$/.test(path) &&
        !/\.spec\.tsx?$/.test(path) &&
        !path.includes('/generated/'),
    );

  const found = (): string[] => {
    const vocabulary = names();
    return readListed(corpus()).flatMap(({ path, text }) =>
      castsIn(path, text, vocabulary),
    );
  };

  it('**1. no code casts to a vocabulary type outside the allowlist**', () => {
    expect(found().filter((cast) => !ALLOWED.has(cast))).toEqual([]);
  });

  it('**2. every allowlisted cast still exists**', () => {
    // A cast that was removed leaves its entry behind, which would then excuse
    // the same text reappearing for a different reason.
    const casts = new Set(found());
    expect([...ALLOWED].filter((entry) => !casts.has(entry))).toEqual([]);
  });

  it('**3. …and the scan sees a cast, and spares comments and imports**', () => {
    const sample = [
      'const status = row.status as OrgStatus;',
      'const codes = raw as readonly PermissionCode[];',
      '// a comment saying `as OrgStatus` is not a cast',
      '  type RoleResponseDtoPermissionCodesItem as PermissionCode,',
      "import { thing as OrgStatus } from 'x';",
      'const fine = values as const;',
    ].join('\n');

    expect(
      castsIn('sample.ts', sample, new Set(['OrgStatus', 'PermissionCode'])),
    ).toEqual([
      'sample.ts: row.status as OrgStatus',
      'sample.ts: raw as readonly PermissionCode[]',
    ]);
  });

  it('**4. the vocabulary comes from contracts, in every shape it is written**', () => {
    const vocabulary = names();

    // One of each shape: an enum, a literal union, an indexed typeof, a
    // template literal, an Uppercase<…>, and a union of other names.
    expect([...vocabulary]).toEqual(
      expect.arrayContaining([
        'OrgStatus',
        'AiProvider',
        'PermissionCode',
        'FrameAnswerStatus',
        'OverLimitDimension',
        'PreferenceType',
      ]),
    );
    expect(vocabulary.size).toBeGreaterThan(100);
    expect(corpus().length).toBeGreaterThan(1000);
  });
});
