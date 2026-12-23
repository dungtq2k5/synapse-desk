import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readListed,
  REPO_ROOT,
  repoFiles,
} from '@synapsedesk/testing/repo-files';
import * as ts from 'typescript';

/** One class name in the source, where it's written, and whether for the web only. */
type ClassUse = { name: string; at: string; web: boolean };

/** The parts of PostCSS this guard uses. */
type Postcss = (plugins: unknown[]) => {
  process: (
    css: string,
    options: { from: undefined },
  ) => Promise<{
    css: string;
    root: { walkRules: (visit: (rule: { selector: string }) => void) => void };
  }>;
};

/** The part of NativeWind's compiler this guard uses. */
type CssToNative = (
  css: string,
  options: object,
) => { rules?: Record<string, { warnings?: unknown[] }> };

/**
 * Every class the mobile app writes is one its Tailwind config knows, and one
 * NativeWind can draw on a phone. Any other is silently nothing: no error, no
 * style (`min-h-18`, a step Tailwind 3 doesn't have, left a box at half its
 * height; `tabular-nums`, which Tailwind knows and NativeWind drops, left a
 * counter's digits uneven).
 *
 * What NativeWind drops is what its compiler warns of. A class inside
 * `Platform.select({ web: … })` never reaches a phone, so it may be one.
 *
 * It reads the string literals inside a `className`-like attribute and inside
 * `cn`, `clsx` and `cva` calls. A class held in a constant and passed on is
 * not followed, nor one written as an object's key.
 */
describe('the mobile app’s classes', () => {
  const APP = join(REPO_ROOT, 'apps/mobile');

  /** Names Tailwind reads in other classes' selectors, with no style of their own. */
  const MARKERS = new Set(['group', 'peer']);

  /**
   * Dropped, and still at work: `h-auto` takes a button's fixed height off as
   * `cn` merges the two, before NativeWind sees either.
   */
  const MERGED_AWAY = new Set(['h-auto']);

  const corpus = () =>
    readListed(
      repoFiles('apps/mobile/src').filter(
        (path) => /\.tsx?$/.test(path) && !/\.spec\.tsx?$/.test(path),
      ),
    );

  const classesIn = (path: string, text: string): ClassUse[] => {
    const file = ts.createSourceFile(
      path,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const found: ClassUse[] = [];
    const visit = (node: ts.Node, styling: boolean, web: boolean): void => {
      // The names of variants, not classes.
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(file) === 'defaultVariants'
      ) {
        return;
      }
      // `size === 'icon'` compares a value.
      if (
        ts.isBinaryExpression(node) &&
        /^[!=]==$/.test(node.operatorToken.getText(file))
      ) {
        return;
      }
      const here =
        styling ||
        (ts.isJsxAttribute(node) &&
          /^(\w*C|c)lassName$/.test(node.name.getText(file))) ||
        (ts.isCallExpression(node) &&
          /^(cn|clsx|cva)$/.test(node.expression.getText(file)));
      const webOnly =
        web ||
        (ts.isPropertyAssignment(node) &&
          node.name.getText(file) === 'web' &&
          ts.isCallExpression(node.parent.parent) &&
          node.parent.parent.expression.getText(file) === 'Platform.select');
      // `'destructive-outline': '…'` names a variant.
      const key =
        ts.isPropertyAssignment(node.parent ?? node) &&
        (node.parent as ts.PropertyAssignment).name === node;
      if (here && !key && ts.isStringLiteralLike(node)) {
        const { line } = file.getLineAndCharacterOfPosition(
          node.getStart(file),
        );
        for (const name of node.text.split(/\s+/).filter(Boolean)) {
          found.push({ name, at: `${path}:${line + 1}`, web: webOnly });
        }
      }
      ts.forEachChild(node, (child) => visit(child, here, webOnly));
    };
    visit(file, false, false);
    return found;
  };

  /** Which of `names` the app's own Tailwind config makes no rule for. */
  let unknownOf: (names: readonly string[]) => Promise<string[]>;
  /** Which of `names` NativeWind's compiler drops a style of. */
  let droppedOf: (names: readonly string[]) => Promise<string[]>;

  beforeAll(() => {
    // The theme is generated and not in git: made here, so a clean checkout
    // has one and a stale local one isn't read.
    const folder = mkdtempSync(join(tmpdir(), 'mobile-theme-'));
    try {
      execFileSync(
        process.execPath,
        [join(APP, 'scripts/build-tokens.mjs'), folder],
        { stdio: 'pipe' },
      );
      const theme = JSON.parse(
        readFileSync(join(folder, 'theme.json'), 'utf8'),
      ) as object;
      jest.doMock(join(APP, 'src/theme/theme.json'), () => theme, {
        virtual: true,
      });
    } finally {
      rmSync(folder, { recursive: true });
    }

    // From the app: the web has its own Tailwind, a major version ahead.
    const load = createRequire(join(APP, 'tailwind.config.js'));
    const config = load('./tailwind.config.js') as object;
    const tailwind = load('tailwindcss') as (config: object) => unknown;
    const postcss = load('postcss') as Postcss;
    const { cssToReactNativeRuntime: toNative } = load(
      'react-native-css-interop/css-to-rn',
    ) as { cssToReactNativeRuntime: CssToNative };
    // What NativeWind's own Metro plugin compiles with.
    const { cssToReactNativeRuntimeOptions: options } = load(
      'nativewind/dist/metro/common',
    ) as { cssToReactNativeRuntimeOptions: object };

    const compile = (names: readonly string[]) =>
      postcss([
        tailwind({ ...config, content: [{ raw: names.join(' ') }] }),
      ]).process('@tailwind utilities;', { from: undefined });

    droppedOf = async (names) => {
      const { rules = {} } = toNative((await compile(names)).css, options);
      return names.filter((name) => rules[name]?.warnings);
    };
    unknownOf = async (names) => {
      const { root } = await compile(names);
      const known = new Set<string>();
      root.walkRules(({ selector }) => {
        for (const [, name = ''] of selector.matchAll(
          /\.((?:\\.|[^\\\s.:>~+,()[\]])+)/g,
        )) {
          known.add(name.replace(/\\(.)/g, '$1'));
        }
      });
      return names.filter((name) => !known.has(name) && !MARKERS.has(name));
    };
  });

  it('**1. each one is a class its Tailwind config knows**', async () => {
    const uses = corpus().flatMap(({ path, text }) => classesIn(path, text));
    const unknown = new Set(
      await unknownOf([...new Set(uses.map(({ name }) => name))]),
    );
    expect(
      uses
        .filter(({ name }) => unknown.has(name))
        .map(({ name, at }) => `${at} ${name}`),
    ).toEqual([]);
  });

  it('**2. …and one NativeWind draws on a phone**', async () => {
    const uses = corpus()
      .flatMap(({ path, text }) => classesIn(path, text))
      .filter(({ name, web }) => !web && !MERGED_AWAY.has(name));
    const dropped = new Set(
      await droppedOf([...new Set(uses.map(({ name }) => name))]),
    );
    expect(
      uses
        .filter(({ name }) => dropped.has(name))
        .map(({ name, at }) => `${at} ${name}`),
    ).toEqual([]);
  });

  it('**3. …and the config refuses what has no style, and spares what has**', async () => {
    expect(
      await unknownOf([
        'min-h-18',
        'min-h-[72px]',
        'bg-primary/90',
        'bg-teal-700',
        'dark:active:bg-accent/50',
        'group-active:underline',
        'aria-invalid:border-destructive',
        '-mt-1',
        'size-2.5',
      ]),
    ).toEqual(['min-h-18', 'bg-teal-700', 'aria-invalid:border-destructive']);
  });

  it('**4. …and the compiler refuses what a phone can’t draw, and spares what it can**', async () => {
    expect(
      await droppedOf([
        'tabular-nums',
        'cursor-default',
        'h-auto',
        'h-9',
        'bg-primary/90',
        'dark:active:bg-accent/50',
        'group-active:underline',
        'font-mono',
        'gap-[3px]',
      ]),
    ).toEqual(['tabular-nums', 'cursor-default', 'h-auto']);
  });

  it('**5. …and the scan sees a class wherever one is written, and spares other strings**', () => {
    const sample = `
      const look = cva('a1', {
        variants: { size: { icon: 'a2', 'no-key': 'a3' } },
        defaultVariants: { size: 'icon' },
      });
      const Box = () => (
        <View testID="no" iconClassName="a4" className={cn('a5', big && 'a6')}>
          <Text className={size === 'icon' ? 'a7' : \`a8\`}>no</Text>
          <Text className={cn(Platform.select({ web: 'w1', native: 'a9' }))} />
          <Text className={look({ web: 'a10' })} />
        </View>
      );`;
    const found = classesIn('sample.tsx', sample);
    expect(found.map(({ name }) => name)).toEqual([
      'a1',
      'a2',
      'a3',
      'a4',
      'a5',
      'a6',
      'a7',
      'a8',
      'w1',
      'a9',
      'a10',
    ]);
    expect(found[1]).toEqual({ name: 'a2', at: 'sample.tsx:3', web: false });
    expect(found.filter(({ web }) => web).map(({ name }) => name)).toEqual([
      'w1',
    ]);
  });

  it('**6. …over the whole app**', () => {
    const files = corpus();
    expect(files.length).toBeGreaterThan(80);
    expect(files.map(({ path }) => path)).toContain(
      'apps/mobile/src/components/ticket/composer.tsx',
    );
    expect(
      files.flatMap(({ path, text }) => classesIn(path, text)).length,
    ).toBeGreaterThan(2000);
  });
});
