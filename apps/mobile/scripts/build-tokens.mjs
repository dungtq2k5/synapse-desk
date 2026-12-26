/**
 * @file Writes the app's theme from the designer's DTCG export
 * (`@synapsedesk/design-tokens`, copied from Figma, never hand-edited):
 *
 * - `src/theme/tokens.css`: every semantic color as a CSS variable, Light on
 *   `:root` and Dark under `prefers-color-scheme: dark`, values resolved (no
 *   primitive is a variable, so none can be used directly). An opaque color is
 *   written as RGB channels (`0 112 118`), so Tailwind's opacity modifier works
 *   on it (`bg-primary/90`); a color with its own alpha is written whole;
 * - `src/theme/theme.json`: each color's name and form (`channels` or
 *   `whole`) and the radius in px, which `tailwind.config.js` turns into
 *   utilities.
 *
 * Names come from each token's Figma code syntax
 * (`$extensions["com.figma"].codeSyntax.WEB`), as on the web, so
 * `bg-primary` means the same token on both. A semantic color or radius
 * without one fails the build.
 *
 *   node scripts/build-tokens.mjs               # writes both files
 *   node scripts/build-tokens.mjs --print-theme # writes neither; theme.json's
 *                                               # content on stdout, for repo-guards
 *
 * Any other argument fails the build.
 */
import StyleDictionary from 'style-dictionary';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS = dirname(
  createRequire(import.meta.url).resolve(
    '@synapsedesk/design-tokens/package.json',
  ),
);
const OUTPUT = join(HERE, '../src/theme');
const { values: flags } = parseArgs({
  options: { 'print-theme': { type: 'boolean' } },
});

/** The variable name a token's Figma code syntax names: `var(--x)` → `x`. */
function webName(token) {
  const web = token.$extensions?.['com.figma']?.codeSyntax?.WEB;
  const match = typeof web === 'string' && /^var\(--([\w-]+)\)$/.exec(web);
  if (!match) {
    throw new Error(
      `Token ${token.path.join('.')} has no Figma WEB code syntax; ` +
        'every semantic color and radius needs one.',
    );
  }
  return match[1];
}

/** One mode's semantic colors and radius, resolved: `{ name: value }`. */
async function mode(semanticFile) {
  const dictionary = await new StyleDictionary({
    usesDtcg: true,
    log: { verbosity: 'silent', warnings: 'disabled' },
    source: [join(TOKENS, 'primitives.json'), join(TOKENS, semanticFile)],
    platforms: { mobile: { transforms: ['color/css'] } },
  }).getPlatformTokens('mobile');

  const values = {};
  for (const token of dictionary.allTokens) {
    if (token.filePath.endsWith('primitives.json')) continue;
    if (token.$type !== 'color' && token.$type !== 'dimension') continue;
    values[webName(token)] = token.$value;
  }
  return values;
}

const light = await mode('semantic.light.json');
const dark = await mode('semantic.dark.json');

const radius = /^(\d+)px$/.exec(light.radius ?? '');
if (!radius || light.radius !== dark.radius) {
  throw new Error(
    `The radius must be one px value in both modes; got ${light.radius} and ${dark.radius}.`,
  );
}

const colors = Object.keys(light).filter((name) => name !== 'radius');
const missing = colors.filter((name) => !(name in dark));
if (missing.length > 0) {
  throw new Error(`Dark mode has no value for: ${missing.join(', ')}.`);
}

/** `#rrggbb` as `r g b`; null for any other form (a color with alpha). */
const channels = (value) => {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  return hex
    ? hex
        .slice(1)
        .map((pair) => Number.parseInt(pair, 16))
        .join(' ')
    : null;
};

/** `channels` when the color is opaque in both modes, else `whole`. */
const forms = Object.fromEntries(
  colors.map((name) => [
    name,
    channels(light[name]) && channels(dark[name]) ? 'channels' : 'whole',
  ]),
);

const block = (values, indent) =>
  colors
    .map((name) => {
      const value =
        forms[name] === 'channels' ? channels(values[name]) : values[name];
      return `${indent}--${name}: ${value};`;
    })
    .join('\n');

const theme = `${JSON.stringify({ colors: forms, radius: Number(radius[1]) }, null, 2)}\n`;

if (flags['print-theme']) {
  process.stdout.write(theme);
} else {
  mkdirSync(OUTPUT, { recursive: true });
  writeFileSync(
    join(OUTPUT, 'tokens.css'),
    `:root {\n${block(light, '  ')}\n}\n\n` +
      `@media (prefers-color-scheme: dark) {\n  :root {\n${block(dark, '    ')}\n  }\n}\n`,
  );
  writeFileSync(join(OUTPUT, 'theme.json'), theme);
  console.log(`Wrote ${colors.length} colors and the radius to ${OUTPUT}`);
}
