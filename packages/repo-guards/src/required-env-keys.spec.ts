import { parseEnvFile } from '@synapsedesk/testing/env-file';
import { readRepoFiles } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';

/**
 * Every env file a process starts from sets every variable that process
 * requires, so it boots.
 *
 * - the contract harness's `test/gateway-contract/gateway.env`, for the
 *   gateway it launches. A launch's own values (ports, peer URLs) are
 *   assigned over the file, but the file still sets each key, so a key the
 *   harness forgets to assign has a value rather than a dead launch.
 *
 * The scan runs from each service's schema toward the file. A required
 * variable is one the service refuses to start without: a key in its Joi
 * schema (`env.validation.ts`) whose own rule says `.required()`. One required
 * only under a condition (`.when(…, { then: Joi.required() })`) depends on a
 * choice the env file makes, so it isn't counted. A key with a default is
 * optional and may stay out of the file. The file must SET a required key: a
 * commented line doesn't count.
 *
 * @example a new `.required()` key in the gateway's schema fails here until
 *   `gateway.env` sets it.
 */
describe('the env files a process starts from', () => {
  /** Each env file a process starts from, and the service it starts. */
  const STARTS: Readonly<Record<string, string>> = {
    'test/gateway-contract/gateway.env': 'api-gateway',
  };

  /** service -> the keys it requires, read from its schema as text. */
  const required = (): Map<string, Set<string>> => {
    const byService = new Map<string, Set<string>>();

    for (const { path, text } of readRepoFiles(
      'services/*/src/**/env.validation.ts',
    )) {
      // Each key's rule runs to the next top-level key.
      const parts = stripComments(text).split(/^ {2}([A-Z][A-Z0-9_]*):/m);
      const keys = new Set<string>();
      for (let i = 1; i < parts.length; i += 2) {
        if (/(?<!Joi)\.required\(\)/.test(parts[i + 1])) keys.add(parts[i]);
      }
      byService.set(path.split('/')[1], keys);
    }

    return byService;
  };

  it('**every key a service requires is set in each env file it starts from**', () => {
    const schemas = required();
    const missing = Object.entries(STARTS).flatMap(([file, service]) => {
      const [{ text }] = readRepoFiles(file);
      const set = new Set(Object.keys(parseEnvFile(text)));
      const keys = schemas.get(service);
      // A start whose service has no schema read would be vacuously green.
      expect(keys?.size).toBeGreaterThanOrEqual(4);

      return [...keys!]
        .filter((key) => !set.has(key))
        .map((key) => `${file}: ${key}`);
    });

    expect(missing).toEqual([]);
  });
});
