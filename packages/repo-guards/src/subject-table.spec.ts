import * as contracts from '@synapsedesk/contracts';
import { DURABLE_SUBJECTS } from '@synapsedesk/nest-common';
import { readListed } from '@synapsedesk/testing/repo-files';

/**
 * `docs/api-endpoints-plan.md` §8.1 lists every NATS subject, and only those.
 *
 * The `*_PATTERNS` registries under `packages/contracts/src/contracts/` are
 * where a subject exists; §8.1 is where a reader learns who publishes and who
 * consumes it. A subject added to a registry and not to the table is one a
 * reader can't find; a row whose subject left the registries describes nothing.
 *
 * The subjects are the backticked names in each row's FIRST cell (later cells
 * name socket events and types in backticks too). A struck-through row
 * (`~~…~~`) records a subject that was never built, and is left out.
 */
describe('§8.1 lists every NATS subject', () => {
  const DOC = 'docs/api-endpoints-plan.md';

  /** §8.1's rows: the subjects in the first cell, and the Kind column. */
  const rows = (): { subjects: string[]; kind: string }[] => {
    const [doc] = readListed([DOC]);
    if (!doc) throw new Error(`${DOC} is missing`);
    const start = doc.text.indexOf('### 8.1');
    const end = doc.text.indexOf('\n## ', start);
    const section = doc.text.slice(start, end);

    return section
      .split('\n')
      .filter((line) => line.startsWith('| `') && !line.startsWith('| ~~'))
      .map((line) => {
        const [first, kind] = line.split('|').slice(1, 3);
        return {
          subjects: [...first.matchAll(/`([^`]+)`/gu)].map((m) => m[1]),
          kind: kind.trim(),
        };
      });
  };

  /** Every subject the registries hold: each `*_PATTERNS` export's values. */
  const registered = (): string[] =>
    Object.entries(contracts)
      .filter(([name]) => /_PATTERNS$/u.test(name))
      .flatMap(([, registry]) =>
        Object.values(registry as Record<string, unknown>).filter(
          (value): value is string => typeof value === 'string',
        ),
      );

  it('the floor: the table and the registries both read', () => {
    // An extraction that finds nothing would make the equality below vacuous.
    expect(rows().flatMap((row) => row.subjects).length).toBeGreaterThanOrEqual(
      20,
    );
    expect(registered().length).toBeGreaterThanOrEqual(20);
  });

  it("**the table's subjects are exactly the registries'**", () => {
    const table = rows().flatMap((row) => row.subjects);

    expect([...new Set(table)].sort()).toEqual(
      [...new Set(registered())].sort(),
    );
    // And each appears once.
    expect(table.length).toBe(new Set(table).size);
  });

  it('**and its Kind says JetStream exactly for the durable subjects**', () => {
    const durable: ReadonlySet<string> = new Set(DURABLE_SUBJECTS);
    const wrong = rows().flatMap(({ subjects, kind }) =>
      subjects
        .filter((subject) => (kind === 'JetStream') !== durable.has(subject))
        .map((subject) => `${subject}: ${kind}`),
    );

    expect(wrong).toEqual([]);
  });
});
