import vm from 'node:vm';

/**
 * Refuses to load a Jest config unless Node runs with
 * `--experimental-vm-modules`.
 *
 * Jest runs a test file in a `vm` context, and Node lets that context load an
 * ES module (`require()` of an ESM-only package, or a dynamic `import()`)
 * only with the flag on. The services depend on ESM-only packages (Nest 12's
 * whole line, `node-fetch` 3 under the storage client), so without it a suite
 * fails at its first such import, or stalls inside a client's retries. Every
 * `npm run test*` script passes the flag; this check makes a run that skips
 * it fail at once, saying why. `vm.SourceTextModule` exists only with the
 * flag on.
 *
 * @example requireVmModules(); // first line of a Jest config
 */
export function requireVmModules(): void {
  if (!('SourceTextModule' in vm)) {
    throw new Error(
      "Jest here needs Node's --experimental-vm-modules: run it through `npm run test` (or another test script), or start Jest with `node --experimental-vm-modules node_modules/jest/bin/jest.js`.",
    );
  }
}
