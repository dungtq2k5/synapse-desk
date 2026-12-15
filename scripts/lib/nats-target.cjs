/**
 * Which broker `nats:reset` clears: named, never assumed.
 *
 * Two local brokers run side by side, the dev stack's (`NATS_PORT`, 4222) and
 * the e2e suites' (`NATS_TEST_PORT`, 24222), so "is it local" no longer tells
 * them apart. The caller names one (`--broker=dev` or `--broker=test`), and a
 * name resolving to the other's port is refused.
 *
 * @example resolveBroker(['--broker=test'], process.env, { dev: 4222, test: 24222 })
 *   // 'nats://localhost:24222'
 */
const portOf = (url) => {
  const match = /:(\d+)(?:\/|$)/.exec(url);
  return match ? Number(match[1]) : 4222;
};

/**
 * @param {string[]} argv the script's arguments
 * @param {Record<string, string | undefined>} env `NATS_URL` for the dev broker
 * @param {{ dev: number, test: number }} ports the two brokers' client ports
 * @returns {string} the URL to clear
 * @throws {Error} naming the reason: no broker named, an unknown one, or one
 *   that resolves to the other broker's port
 */
function resolveBroker(argv, env, ports) {
  const named = argv.find((arg) => arg.startsWith('--broker='));
  if (!named) {
    throw new Error(
      'Name the broker: --broker=dev (the dev stack) or --broker=test (the e2e suites)',
    );
  }
  const broker = named.slice('--broker='.length);

  if (broker === 'dev') {
    const url = env.NATS_URL ?? `nats://localhost:${ports.dev}`;
    if (portOf(url) === ports.test) {
      throw new Error(
        `--broker=dev resolves to ${url}, the e2e suites' broker (port ${ports.test})`,
      );
    }
    return url;
  }
  if (broker === 'test') {
    const url = `nats://localhost:${ports.test}`;
    if (ports.test === ports.dev) {
      throw new Error(
        `--broker=test resolves to ${url}, the dev stack's broker (port ${ports.dev})`,
      );
    }
    return url;
  }
  throw new Error(
    `Unknown broker '${broker}': use --broker=dev or --broker=test`,
  );
}

/**
 * The two ports, from the environment or the root `.env` / `.env.example`
 * (where `docker-compose.yml` reads them), in that order.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string[]} files the env files' contents, most specific first
 */
function brokerPorts(env, files) {
  const read = (key, fallback) => {
    if (env[key]) return Number(env[key]);
    for (const text of files) {
      const match = new RegExp(String.raw`^${key}\s*=\s*(\d+)`, 'm').exec(text);
      if (match) return Number(match[1]);
    }
    return fallback;
  };
  return { dev: read('NATS_PORT', 4222), test: read('NATS_TEST_PORT', 24222) };
}

module.exports = { resolveBroker, brokerPorts };
