/**
 * An ES module as a compiled default import expects it.
 *
 * Under `--experimental-vm-modules` Jest's `require()` of an ESM-only package
 * returns its module namespace, without the `__esModule` mark that compiled
 * code checks before taking `.default`. So `import Markdown from
 * 'react-markdown'` would get the namespace object instead of the component.
 * Next's bundle doesn't have the problem; only Jest does.
 *
 * Loads the package's real entry by its file path (the moduleNameMapper that
 * points here matches only the bare name), and re-exports it marked.
 */
const { existsSync, readFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

module.exports = function esModule(name) {
  // Found on disk: the package exports no `package.json`, and resolving the
  // bare name would come back to this proxy.
  let dir = __dirname;
  while (!existsSync(join(dir, 'node_modules', name, 'package.json'))) {
    if (dirname(dir) === dir) throw new Error(`${name} isn't installed`);
    dir = dirname(dir);
  }
  const root = join(dir, 'node_modules', name);
  const { exports: entry, main } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  );
  const file =
    (typeof entry === 'string'
      ? entry
      : (entry?.['.']?.default ?? entry?.['.'])) ?? main;
  return { __esModule: true, ...require(join(root, file)) };
};
