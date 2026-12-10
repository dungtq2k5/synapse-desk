import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * One place writes a date or a time for a person: contracts'
 * `date-text.config.ts`. Nothing else in the apps, packages or services
 * builds a date formatter, specs included, so changing that module changes the
 * display everywhere.
 *
 * What it forbids, outside that file:
 *
 * - `DateTimeFormat` (as `Intl.DateTimeFormat` or an alias of it) and
 *   `RelativeTimeFormat`;
 * - `toLocaleDateString(` and `toLocaleTimeString(`, which only a date has;
 * - a date's `toLocaleString(`. A number's (`count.toLocaleString('en-US')`)
 *   is out of scope, so a call is a date's only when the call itself says so:
 *   its receiver is `new Date(…)` or a name that reads as a moment (`…Date`,
 *   `…At`, `…Until`, `…Time`, `now`), or its options name a date or time part.
 *   A date held under any other name and called with no such options reads
 *   like a number's and is not caught.
 *
 * Comments are skipped; a native `<input type="date">` and the typed-date
 * helpers (`usDate`, `isoDate`) build no formatter, so they never match.
 */
describe('one place writes a date', () => {
  const MODULE = 'packages/contracts/src/configs/date-text.config.ts';
  /** This guard spells the patterns it looks for, in its rules and samples. */
  const SELF = 'packages/repo-guards/src/date-text.spec.ts';

  const FORMATTER = /\b(?:DateTimeFormat|RelativeTimeFormat)\b/;
  const DATE_ONLY_CALL = /\.toLocale(?:Date|Time)String\(/;
  const DATE_RECEIVER =
    /(?:new Date\([^()]*\)|\b(?:\w*(?:Date|At|Until|Time)|date|time|now))\s*\)?\.toLocaleString\(/;
  const DATE_OPTIONS =
    /\.toLocaleString\([^)]*\b(?:weekday|era|year|month|day|hour|minute|second|hour12|hourCycle|timeZone|timeZoneName|dateStyle|timeStyle)\s*:/;

  /** Drops comments, keeping line numbers. */
  const code = (text: string): string[] =>
    text
      .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''))
      .split('\n')
      .map((line) => line.replace(/(^|[^:'"`])\/\/.*$/, '$1'));

  const formattersIn = (path: string, text: string): string[] =>
    code(text).flatMap((line, index) =>
      [FORMATTER, DATE_ONLY_CALL, DATE_RECEIVER, DATE_OPTIONS].some((rule) =>
        rule.test(line),
      )
        ? [`${path}:${index + 1}: ${line.trim()}`]
        : [],
    );

  const corpus = (): string[] =>
    repoFiles('services', 'packages', 'apps').filter(
      (path) =>
        /^(?:services|packages|apps)\/[^/]+\/src\//.test(path) &&
        /\.tsx?$/.test(path) &&
        !path.includes('/generated/'),
    );

  it('**1. no date or time formatter outside the one module**', () => {
    expect(
      readListed(
        corpus().filter((path) => path !== MODULE && path !== SELF),
      ).flatMap(({ path, text }) => formattersIn(path, text)),
    ).toEqual([]);
  });

  it('**2. …and the one module is where they are**', () => {
    // If it moved or stopped formatting, row 1 would pass on nothing.
    const [module] = readListed([MODULE]);
    expect(module?.text).toMatch(/new Intl\.DateTimeFormat\(DISPLAY_LOCALE/);
  });

  it('**3. the scan sees each kind of formatter, and spares a number’s, a comment and a date input**', () => {
    const sample = [
      "const f = new Intl.DateTimeFormat('en-GB', { day: 'numeric' });",
      'const { DateTimeFormat } = Intl;',
      "label = at.toLocaleDateString('en-US');",
      'label = at.toLocaleTimeString();',
      'label = createdAt.toLocaleString();',
      "label = new Date(at).toLocaleString('en-US');",
      "label = value.toLocaleString('en-US', { month: 'short' });",
      // Spared:
      "label = count.toLocaleString('en-US');",
      'label = chunks.toLocaleString();',
      '// formerly new Intl.DateTimeFormat(…) and toLocaleDateString()',
      ' * `toLocaleTimeString` was here',
      '<input type="date" value={from} />',
      'const typed = usDate(iso);',
    ].join('\n');

    expect(formattersIn('sample.tsx', sample)).toEqual([
      "sample.tsx:1: const f = new Intl.DateTimeFormat('en-GB', { day: 'numeric' });",
      'sample.tsx:2: const { DateTimeFormat } = Intl;',
      "sample.tsx:3: label = at.toLocaleDateString('en-US');",
      'sample.tsx:4: label = at.toLocaleTimeString();',
      'sample.tsx:5: label = createdAt.toLocaleString();',
      "sample.tsx:6: label = new Date(at).toLocaleString('en-US');",
      "sample.tsx:7: label = value.toLocaleString('en-US', { month: 'short' });",
    ]);
  });

  it('**4. the corpus is every app, package and service, specs included**', () => {
    const paths = corpus();
    expect(paths.length).toBeGreaterThan(1500);
    for (const root of [
      'apps/web/src/',
      'apps/mobile/src/',
      'packages/client-logic/src/',
      'services/auth-service/src/',
      'services/notification-service/src/',
    ]) {
      expect(paths.some((path) => path.startsWith(root))).toBe(true);
    }
    expect(paths.some((path) => path.endsWith('.spec.tsx'))).toBe(true);
    expect(paths).toContain(MODULE);
  });
});
