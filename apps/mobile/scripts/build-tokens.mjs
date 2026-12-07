/**
 * @file Writes the app's theme from the designer's DTCG export (the web's
 * `design-tokens/`, copied from Figma, never hand-edited):
 *
 * - `src/theme/tokens.css`: every semantic color and the radius as CSS
 *   variables, Light on `:root` and Dark under `prefers-color-scheme: dark`,
 *   values resolved (no primitive is a variable, so none can be used directly);
 * - `src/theme/theme.json`: the color names and the radius in px, which
 *   `tailwind.config.js` turns into utilities.
 *
 * Names come from each token's Figma code syntax
 * (`$extensions["com.figma"].codeSyntax.WEB`), as on the web, so
 * `bg-primary` means the same token on both. A semantic color or radius
 * without one fails the build.
 *
 *   node scripts/build-tokens.mjs
 */
import StyleDictionary from 'style-dictionary';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKENS = join(HERE, '../../web/design-tokens');
const OUTPUT = join(HERE, '../src/theme');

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

const block = (values, indent) =>
  colors.map((name) => `${indent}--${name}: ${values[name]};`).join('\n');

mkdirSync(OUTPUT, { recursive: true });
writeFileSync(
  join(OUTPUT, 'tokens.css'),
  `:root {\n${block(light, '  ')}\n}\n\n` +
    `@media (prefers-color-scheme: dark) {\n  :root {\n${block(dark, '    ')}\n  }\n}\n`,
);
writeFileSync(
  join(OUTPUT, 'theme.json'),
  `${JSON.stringify({ colors, radius: Number(radius[1]) }, null, 2)}\n`,
);
console.log(`Wrote ${colors.length} colors and the radius to ${OUTPUT}`);
