import { readRepoFiles } from '@synapsedesk/testing/repo-files';

/**
 * A variable the caller sets wins over a service's `.env`, in every service.
 *
 * The Nest services load `.env` through `ConfigModule`, which never replaces a
 * variable already set. rag-service loads it through python-dotenv's CLI,
 * whose `run` REPLACES one by default, so its scripts pass `--no-override`.
 * Without it a harness's `AI_*_PROVIDER=ollama` became `.env`'s `gemini`, and
 * a load run meant for Ollama called Gemini.
 *
 * The scan runs from the scripts: every npm script that starts a program
 * through python-dotenv's `run` carries `--no-override`.
 *
 * @example `".venv/bin/dotenv -f .env run -- python -m app"` fails here;
 *   `".venv/bin/dotenv -f .env run --no-override -- python -m app"` passes.
 */
describe('a caller-set variable wins over a .env', () => {
  /** Every npm script that runs a program through python-dotenv's `run`. */
  const dotenvRuns = (): { where: string; command: string }[] =>
    // `*` crosses `/` in a git pathspec: every workspace's manifest.
    readRepoFiles('*package.json').flatMap(({ path, text }) =>
      Object.entries(
        (JSON.parse(text) as { scripts?: Record<string, string> }).scripts ??
          {},
      )
        .filter(([, command]) => /\bdotenv\b.*\srun(\s|$)/.test(command))
        .filter(([, command]) => command.includes('.venv/bin/dotenv'))
        .map(([name, command]) => ({ where: `${path} ${name}`, command })),
    );

  it('every python-dotenv `run` in a script passes --no-override', () => {
    const replacing = dotenvRuns()
      .filter(({ command }) => !/\srun\s+--no-override(\s|$)/.test(command))
      .map(({ where, command }) => `${where}: ${command}`);

    expect(replacing).toEqual([]);
  });

  it('the scan sees the Python services’ launch lines — control', () => {
    // A scan that matched nothing would pass on a repo that still overrides.
    expect(dotenvRuns().map(({ where }) => where)).toEqual(
      expect.arrayContaining([
        'services/rag-service/package.json dev',
        'services/rag-service/package.json start:prod',
        'services/speech-service/package.json dev',
        'services/speech-service/package.json start:prod',
      ]),
    );
  });
});
