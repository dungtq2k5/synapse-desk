import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESUMABLE_INGESTION_STATUSES } from '@synapsedesk/contracts';

describe('the one-live-job-per-document index', () => {
  it('lists exactly the resumable statuses', () => {
    // `CREATE UNIQUE INDEX IF NOT EXISTS` never rebuilds an existing index, so
    // the predicate stays a literal; this holds it to the contract's list.
    const source = readFileSync(join(__dirname, 'database.seeder.ts'), 'utf8');
    const predicate =
      /"ingestion_jobs_one_live_per_document"[\s\S]*?WHERE "status" IN \(([^)]*)\)/.exec(
        source,
      )?.[1];

    expect(predicate).toBeDefined();
    expect(
      predicate?.split(',').map((value) => value.trim().slice(1, -1)),
    ).toEqual([...RESUMABLE_INGESTION_STATUSES]);
  });
});
