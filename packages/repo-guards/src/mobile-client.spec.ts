import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { readRepoFiles, REPO_ROOT } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';

/**
 * The mobile client's boundaries, read from the files.
 *
 * - **No `fetch(` in the app.** Every call goes through the session fetcher
 *   (`createSessionFetcher` in `@synapsedesk/api-client`), which holds the
 *   cookie jar's refresh; a direct `fetch` would have none of it.
 * - **No color literal**, no raw primitive and no palette utility: a
 *   component's color is a semantic token, which switches with the theme.
 *   Two named exceptions, artwork as SVG strings: the lockup, and Google's
 *   "G" on its sign-in button.
 * - **The lockup is the web's**, byte for byte: the app carries the two SVGs
 *   as strings, and these are held equal to `apps/web/public/lockup-*.svg`.
 * - **Google's "G" is the web's**: the same four paths, each filled with the
 *   `color.google.*` primitive the web's button draws it in.
 * - **The thread is the web's**, byte for byte: `lib/thread.ts`, which orders
 *   a request's entries and decides where "Ask a person" goes, is
 *   `packages/client-logic/src/thread.ts` copied, so the two clients can't
 *   tell a conversation differently.
 */
describe('the mobile client', () => {
  const LOCKUP = 'apps/mobile/src/components/brand/lockup-svg.ts';
  const GOOGLE_G = 'apps/mobile/src/components/brand/google-g-svg.ts';

  const sources = () =>
    readRepoFiles('apps/mobile/src').filter(
      ({ path }) => /\.(ts|tsx)$/.test(path) && !/\.spec\.tsx?$/.test(path),
    );

  it('**no `fetch(` in the app**', () => {
    const files = sources();
    // The floor: the scan reads the app at all.
    expect(files.map(({ path }) => path)).toContain(
      'apps/mobile/src/lib/session.ts',
    );

    expect(
      files
        .filter(({ text }) => /(?<![\w$])fetch\s*\(/.test(stripComments(text)))
        .map(({ path }) => path),
    ).toEqual([]);
  });

  const COLOR_LITERAL: RegExp[] = [
    /#[0-9a-fA-F]{3,8}\b/, // a hex color anywhere in code
    /\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/,
    /\[#[0-9a-fA-F]{3,8}\]/, // a Tailwind arbitrary color
    /var\(--color-[a-z]+-\d{2,3}\)/, // a raw primitive
    // A Tailwind palette utility. The palette is replaced, so it renders nothing.
    /(?<![\w-])(?:bg|text|border|ring|outline|fill|stroke|from|via|to|shadow|decoration|divide|placeholder|caret)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})\b/,
  ];

  const colorViolations = (source: string): RegExp[] =>
    COLOR_LITERAL.filter((pattern) => pattern.test(stripComments(source)));

  it('**no color literal and no raw primitive** in the app', () => {
    const files = sources().filter(
      ({ path }) => path !== LOCKUP && path !== GOOGLE_G,
    );
    expect(files.length).toBeGreaterThan(10);

    expect(
      files
        .filter(({ text }) => colorViolations(text).length > 0)
        .map(({ path }) => path),
    ).toEqual([]);
  });

  it('the color scan sees a literal and spares a semantic class', () => {
    expect(colorViolations("style={{ color: '#006e75' }}")).toHaveLength(1);
    expect(colorViolations("style={{ color: 'rgb(0 0 0)' }}")).toHaveLength(1);
    expect(colorViolations('className="bg-[#006e75]"')).toHaveLength(2);
    expect(colorViolations('className="text-white"')).toHaveLength(1);
    expect(colorViolations('className="text-teal-700"')).toHaveLength(1);
    expect(
      colorViolations(
        'className="bg-primary/90 text-primary-foreground border-destructive-border"',
      ),
    ).toEqual([]);
  });

  it('**the lockup is the web’s**, both themes, byte for byte', () => {
    const [{ text }] = readRepoFiles(LOCKUP);
    const exports: Record<string, unknown> = {};
    runInNewContext(
      ts.transpileModule(text, {
        compilerOptions: { module: ts.ModuleKind.CommonJS },
      }).outputText,
      { exports },
    );
    const web = (theme: string) =>
      readFileSync(
        join(REPO_ROOT, `apps/web/public/lockup-${theme}.svg`),
        'utf8',
      );

    expect(exports.LOCKUP_LIGHT).toBe(web('light'));
    expect(exports.LOCKUP_DARK).toBe(web('dark'));
  });

  it('**the thread is the web’s**: `lib/thread.ts`, byte for byte', () => {
    const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');

    expect(read('apps/mobile/src/lib/thread.ts')).toBe(
      read('packages/client-logic/src/thread.ts'),
    );
  });

  it('**Google’s “G” is the web’s**: its paths, in the Google primitives', () => {
    const [{ text }] = readRepoFiles(GOOGLE_G);
    const exports: Record<string, string> = {};
    runInNewContext(
      ts.transpileModule(text, {
        compilerOptions: { module: ts.ModuleKind.CommonJS },
      }).outputText,
      { exports },
    );
    const app = [
      ...exports.GOOGLE_G.matchAll(/<path fill="([^"]+)" d="([^"]+)"\/>/g),
    ].map(([, fill, d]) => ({ fill, d }));

    const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');
    const primitives = JSON.parse(
      read('packages/design-tokens/primitives.json'),
    ) as {
      color: { google: Record<string, { $value: string }> };
    };
    const web = [
      ...read('apps/web/src/components/auth/google-button.tsx').matchAll(
        /fill="var\(--color-google-(\w+)\)"\s*d="([^"]+)"/g,
      ),
    ].map(([, name, d]) => ({
      fill: primitives.color.google[name].$value,
      d,
    }));

    // The floor: both sides found the four paths.
    expect(web).toHaveLength(4);
    expect(app).toEqual(web);
  });
});
