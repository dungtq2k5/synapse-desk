/**
 * Jest's node environment, reporting coverage to Stryker when Stryker runs the
 * suite (`npm run mutation:web`). Outside a Stryker run it is Jest's node
 * environment unchanged.
 *
 * For the specs that need node rather than the config's jsdom: they name it
 * in their `@jest-environment` docblock. Stryker wraps the config's environment
 * itself but not one a docblock picks, and without this its per-test coverage
 * misses those specs and the run refuses to start. Test-only: outside `src`,
 * and the web's lint forbids importing it.
 *
 * @example
 * /** @jest-environment ./jest/node-environment.cjs *\/
 */
const { TestEnvironment } = require('jest-environment-node');
const { mixinJestEnvironment } = require('@stryker-mutator/jest-runner');

module.exports = mixinJestEnvironment(TestEnvironment);
