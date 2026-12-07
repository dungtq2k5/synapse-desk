/**
 * @file `npm run test:load -- <scenario>`: the stack, the load seed, k6, the
 * sampler, and the stack stopped again.
 *
 * ```
 * npm run test:load -- smoke
 * ```
 *
 * 1. **`test/system`'s global setup:** builds, applies the schemas, clears the
 *    dev Redis, Qdrant and JetStream (**destructive, as `test:system` is**;
 *    Postgres is spared), starts the seven built services with the fakes, and
 *    seeds the demo if the database is empty.
 * 2. **The offline AI models** (`RAG_OFFLINE_MODEL`, `INGESTION_OFFLINE_MODEL`)
 *    are on before the start, so no route can reach Gemini, whatever `.env`
 *    holds. Default scenarios measure the services with zero AI latency.
 * 3. **The load seed** (`seed.ts`) and its top-up, then the accounts file.
 * 4. **k6 from its pinned image** (`grafana/k6:2.3.0`), on the host network:
 *    the web dashboard at http://localhost:5665 during the run, the HTML
 *    report and the end-of-run summary written to `test/load/results/<time>/`
 *    with the sampler's CSV.
 *
 * The machine runs nothing else meanwhile: the numbers measure this PC.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import globalSetup from '../system/utils/global-setup';
import globalTeardown from '../system/utils/global-teardown';
import { REPO_ROOT } from '../system/utils/services';
import { indexAiDocuments } from './ai-documents';
import { startSampler } from './sampler';
import { SEED_DIR, ensureLoadSeed, topUp, writeAccounts } from './seed';

const K6_IMAGE = 'grafana/k6:2.3.0';
const LOAD_DIR = join(REPO_ROOT, 'test/load');

async function main(): Promise<number> {
  const scenario = process.argv[2];
  if (!scenario || !existsSync(join(LOAD_DIR, 'k6', `${scenario}.ts`))) {
    throw new Error(
      `Name a scenario in test/load/k6/: npm run test:load -- <name> (got '${scenario ?? ''}').`,
    );
  }

  const ai = scenario === 'ai';
  if (ai) {
    // The AI scenario: Ollama for every model, never Gemini.
    process.env.AI_GENERATION_PROVIDER = 'ollama';
    process.env.AI_EMBEDDING_PROVIDER = 'ollama';
  } else {
    process.env.RAG_OFFLINE_MODEL = 'true';
    process.env.INGESTION_OFFLINE_MODEL = 'true';
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const results = join(LOAD_DIR, 'results', `${stamp}-${scenario}`);
  mkdirSync(results, { recursive: true });

  await globalSetup();
  let stopSampler = (): void => undefined;
  try {
    await ensureLoadSeed();
    await topUp();
    const accounts = await writeAccounts();
    if (ai) {
      reembedForOllama();
      await indexAiDocuments(accounts);
    }
    stopSampler = startSampler(join(results, 'samples.csv'));
    const code = await k6(scenario, results);
    console.log(`Results: ${results.slice(REPO_ROOT.length + 1)}`);
    return code;
  } finally {
    stopSampler();
    await globalTeardown();
  }
}

/**
 * Indexes every document chunk with Ollama's embedding model, after the setup
 * dropped Qdrant's collection: the AI scenario's Ask and Chat retrieve from
 * it. Run with ingestion's own `AI_EMBEDDING_PROVIDER` (gemini in its `.env`),
 * so the tool doesn't refuse `--model ollama` as the active collection; that
 * refusal guards chunks ingested during the run, and this run ingests none.
 */
function reembedForOllama(): void {
  const env = { ...process.env };
  delete env.AI_EMBEDDING_PROVIDER;
  delete env.AI_GENERATION_PROVIDER;
  execFileSync('npm', ['run', 'ai:reembed', '--', '--model', 'ollama'], {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  });
}

/** k6 in its container, as this user, with the scripts, the accounts and the results mounted. */
function k6(scenario: string, results: string): Promise<number> {
  const args = [
    'run',
    '--rm',
    '--network',
    'host',
    '--user',
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '-v',
    `${join(LOAD_DIR, 'k6')}:/scripts:ro`,
    '-v',
    `${SEED_DIR}:/seed:ro`,
    '-v',
    `${results}:/results`,
    '-e',
    'K6_WEB_DASHBOARD=true',
    '-e',
    'K6_WEB_DASHBOARD_EXPORT=/results/report.html',
    '-e',
    'BASE_URL=http://localhost:3000',
    '-e',
    'ACCOUNTS=/seed/accounts.json',
    ...(process.env.LOAD_DURATION
      ? ['-e', `LOAD_DURATION=${process.env.LOAD_DURATION}`]
      : []),
    K6_IMAGE,
    'run',
    '--summary-export=/results/summary.json',
    // Every sample, for throughput and latency per interval.
    '--out',
    'csv=/results/metrics.csv.gz',
    `/scripts/${scenario}.ts`,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
