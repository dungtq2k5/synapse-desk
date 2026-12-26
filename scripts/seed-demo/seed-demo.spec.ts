import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { faker } from '@faker-js/faker';
import {
  FREE_TIER_ENTITLEMENTS,
  OrgStatus,
  PLAN_GRANT_FIELDS,
} from '@synapsedesk/contracts';
import { DEFAULT_SEED, applyRefusal, parseArgs, rerunRefusal } from './args';
import { runStep, SEED_EDGES, STEPS, type StepContext } from './registry';
import { PROFILES, bytesFor, countFor, type Profile } from './profiles';
import {
  DEMO_PASSWORD,
  catalogPlans,
  grantsOf,
  planTenant,
  seedPassword,
} from './steps/auth.step';
import { historyFor, ticketCountFor } from './steps/ticket.step';
import {
  DOCUMENT_FIXTURES,
  documentPlanFor,
  fixtureFor,
} from './steps/ingestion.step';
import type { ManifestTenant } from './manifest';
import { REPO_ROOT as REPO } from './paths';

/**
 * The four properties whose absence would matter.
 *
 * A seeder is a script and earns fewer tests than a feature — but two of these
 * guard failures that are invisible until somebody clicks the thing being
 * demonstrated, which is the worst moment to discover them.
 *
 * **No database.** The seeder writes to the DEV databases; a test that seeded
 * one would be writing outside the boundary every suite respects. The steps
 * separate deciding from writing precisely so the decisions can be tested here.
 */
describe('the demo seeder', () => {
  /**
   * The REAL registry, imported rather than mirrored.
   *
   * A copy of the order here asserted nothing about the order there: swapping
   * `ticket` and `ingestion` in `index.ts` left this suite green, which is the
   * failure this test exists to catch.
   */
  const ORDER = STEPS.map((step) => step.service);

  const PLAN = {
    id: 'plan-1',
    name: 'Starter',
    maxAgentSeats: 5,
    maxStorageBytes: 5n * 1024n ** 3n,
    maxDocumentUploads: 1_000,
  };

  /**
   * Strips comments, so a scan reads CODE.
   *
   * The first version of test 6 matched `process.cwd(` inside the docblock that
   * explains why the code no longer calls it — a scan reporting a defect its own
   * fix had documented. Prose that names a symbol is not a use of it.
   */
  const withoutComments = (text: string): string =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /** `tsconfig.json` carries `//` comments, and `JSON.parse` does not. */
  const stripJsonComments = (text: string): string =>
    text.replace(/^\s*\/\/.*$/gm, '');

  beforeEach(() => faker.seed(1));

  it('**a tenant gets every grant of its plan**, the AI tier and budget included', () => {
    const plan = {
      ...FREE_TIER_ENTITLEMENTS,
      aiModelTier: 'QUALITY',
      id: 'plan-1',
      name: 'Enterprise',
    };

    const grants = grantsOf(plan);

    expect(Object.keys(grants).sort()).toEqual([...PLAN_GRANT_FIELDS].sort());
    expect(grants.aiModelTier).toBe('QUALITY');
  });

  it('1. **The step order satisfies every declared EDGE**', () => {
    // Asserted on the edges rather than on "auth is first", which is the
    // weaker property the first draft asked for: an order of
    // `auth → ingestion → ticket` satisfies "auth first" and violates
    // `ai_generations.ticket_id`, writing AI rows that name tickets which do
    // not exist yet.
    //
    // That edge carries no rows today — seeding the AI ledger is out of scope —
    // so this test is the only thing standing between the deferred work and a
    // silent orphan on the day it lands.
    for (const edge of SEED_EDGES) {
      const from = ORDER.indexOf(edge.from);
      const to = ORDER.indexOf(edge.to);

      expect([edge.via, from]).not.toEqual([edge.via, -1]);
      expect([edge.via, to]).not.toEqual([edge.via, -1]);
      // The referenced service is written FIRST.
      expect({ edge: `${edge.from} → ${edge.to}`, ordered: to < from }).toEqual(
        {
          edge: `${edge.from} → ${edge.to}`,
          ordered: true,
        },
      );
    }

    // Vacuity floor: three edges, and the ingestion → ticket one is present.
    expect(SEED_EDGES.length).toBeGreaterThanOrEqual(3);
    expect(
      SEED_EDGES.some((e) => e.from === 'ingestion' && e.to === 'ticket'),
    ).toBe(true);
  });

  it('2. **A seeded tenant is under every plan limit**', () => {
    // The one whose failure produces a demo that works right up until somebody
    // clicks the thing being demonstrated. A direct database write bypasses
    // every enforcement point, so a fixed count would put a tenant over a limit
    // the product does have — demonstrating broken behavior that does not
    // exist.
    for (const profileName of Object.keys(
      PROFILES,
    ) as (keyof typeof PROFILES)[]) {
      const profile = PROFILES[profileName];

      for (let index = 0; index < profile.tenants; index++) {
        const shape = planTenant(PLAN, profile, index, index === 0);

        expect({
          profileName,
          seats: shape.users <= PLAN.maxAgentSeats,
          documents: shape.documents <= PLAN.maxDocumentUploads,
          bytes: shape.storageBytes <= PLAN.maxStorageBytes,
        }).toEqual({
          profileName,
          seats: true,
          documents: true,
          bytes: true,
        });

        // And not vacuously zero — a tenant with nothing in it demos nothing.
        expect(shape.users).toBeGreaterThan(0);
      }
    }
  });

  it('2b. …and a fill above 1 still cannot produce one', () => {
    // The clamp, exercised directly. `countFor` is three lines and removes the
    // whole class, so it is worth proving it removes it rather than assuming.
    expect(countFor(10, 5)).toBe(10);
    expect(countFor(10, -1)).toBe(0);
    expect(countFor(0, 0.5)).toBe(0);
    expect(bytesFor(100n, 5)).toBe(100n);
    expect(bytesFor(100n, -1)).toBe(0n);
    // The ceiling only ever lowers.
    expect(countFor(1_000, 0.9, 50)).toBe(50);
    expect(countFor(10, 0.9, 50)).toBe(9);
  });

  it('3. **The same seed produces the same plan**', () => {
    // A demo you can screenshot twice, row counts a smoke test can assert, and
    // a bug report that says "tenant 3" meaning the same rows elsewhere.
    const run = () => {
      faker.seed(42);

      return Array.from({ length: PROFILES.demo.tenants }, (_, index) =>
        planTenant(PLAN, PROFILES.demo, index, index === 0),
      );
    };

    expect(run()).toEqual(run());

    // Not vacuous: a DIFFERENT seed moves the numbers. Compared on the fields
    // faker decides — `status` and `deleted` are positional by design.
    faker.seed(7);
    const other = Array.from({ length: PROFILES.demo.tenants }, (_, index) =>
      planTenant(PLAN, PROFILES.demo, index, index === 0),
    );
    expect(other.map((t) => t.users)).not.toEqual(run().map((t) => t.users));
  });

  it('4. **Every id a later step writes comes from the manifest**', () => {
    // The cross-database integrity the databases themselves cannot express —
    // there is no foreign key between them, so a step that invented an
    // `organizationId` would write rows unreachable through the API and
    // invisible to every constraint, discoverable only when a page rendered a
    // blank author.
    const tenant: ManifestTenant = {
      organizationId: 'org-1',
      name: 'Acme',
      slug: 'acme',
      planName: 'Starter',
      grants: {
        maxAgentSeats: 5,
        maxStorageBytes: (5n * 1024n ** 3n).toString(),
        maxDocumentUploads: 1_000,
      },
      planned: { documents: 10, storageBytes: (1024n * 1024n).toString() },
      departmentIds: ['dept-1'],
      userIds: ['user-1', 'user-2'],
      adminUserId: 'user-1',
    };

    // The ticket step's count is a function of the manifest's user list, so it
    // cannot describe tickets for users auth never created.
    const tickets = ticketCountFor(tenant, PROFILES.demo);
    expect(tickets).toBeGreaterThanOrEqual(
      tenant.userIds.length * PROFILES.demo.ticketsPerUser[0],
    );
    expect(tickets).toBeLessThanOrEqual(
      tenant.userIds.length * PROFILES.demo.ticketsPerUser[1],
    );

    // The ingestion step SPENDS what auth planned rather than deriving a second
    // answer — two definitions of "how many documents" would drift the moment
    // either fill changed.
    const documents = documentPlanFor(tenant);
    expect(documents.documents).toBe(tenant.planned.documents);
    expect(
      documents.bytesEach * BigInt(documents.documents),
    ).toBeLessThanOrEqual(BigInt(tenant.planned.storageBytes));
  });

  it('5. **The seeder is in the program `npm run typecheck` compiles**', () => {
    // `tsx` runs without typechecking, so a wrong enum member is `undefined` at
    // runtime — measured: `DocumentStatus.COMPLETED` does not exist, Prisma
    // applied the column default, and 200 documents landed `PENDING` while the
    // run reported success. The repository's own typecheck is what catches
    // that, and it only does so if these files are in its include list.
    //
    // **A scan IS the guard here, not a substitute for one.** "The typechecker
    // reads this file" has no runtime expression — nothing observable at
    // execution distinguishes an included file from an excluded one — so there
    // is no behavioral test this stands in for.
    const config = readFileSync(join(REPO, 'tsconfig.json'), 'utf8');
    const include = (
      JSON.parse(stripJsonComments(config)) as {
        include: string[];
      }
    ).include;

    expect(include).toContain('scripts/seed-demo/**/*');

    // Vacuity floor: a rewritten config with one entry must not pass, and the
    // entries the rest of the repo depends on are still there.
    expect(include).toContain('packages/*/src/**/*');
    expect(include).toContain('services/*/src/**/*');
    expect(include.length).toBeGreaterThanOrEqual(4);

    // And no second command claiming to do the same job — one named "typecheck
    // the scripts" would assert that the root typecheck does not.
    const pkg = JSON.parse(
      readFileSync(join(REPO, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(Object.keys(pkg.scripts)).not.toContain('typecheck:scripts');
  });

  it('6. **Nothing in the tool anchors to the working directory**', () => {
    // The tool had two opinions about where it was: databases relative to the
    // source file, manifest relative to `process.cwd()`. Run from `scripts/` it
    // connected to the right three databases and reported "No manifest … run
    // the auth step first" — a true sentence about the wrong file.
    //
    // **A source scan, because the difference has no expression inside this
    // process.** `MANIFEST_PATH` is computed at import, and jest cannot start
    // itself in another directory — an earlier version of this test overrode
    // `process.cwd` afterwards and passed against the defect it was written
    // for. Reproducing it needs a child process started elsewhere; asserting
    // the anchor is the guard that fits in a unit test, and it is exact.
    const sources = ['manifest.ts', 'clients.ts', 'index.ts'].map((file) => ({
      file,
      text: withoutComments(
        readFileSync(join(REPO, 'scripts/seed-demo', file), 'utf8'),
      ),
    }));

    for (const { file, text } of sources) {
      // Vacuity floor: the file resolved and is the one we mean.
      expect([file, text.length > 200]).toEqual([file, true]);
      expect([file, text.includes('process.cwd(')]).toEqual([file, false]);
    }

    // And the anchor they use instead is the file-relative one.
    const paths = readFileSync(
      join(REPO, 'scripts/seed-demo/paths.ts'),
      'utf8',
    );
    expect(paths).toContain('__dirname');
    // The pattern fires: `process.cwd(` is a string these files COULD contain,
    // and the check above is not passing because the needle never matches.
    expect(`const p = process.cwd();`).toContain('process.cwd(');
  });

  it('7. **A plan granting zero seats produces no tenant, not a tenant with one user**', () => {
    // The single call whose result could exceed the grant, when the grant is
    // zero. `MIN_AGENT_SEATS = 1` makes it unreachable through the API — and
    // that is a `@Min()` on a gateway request DTO, which this tool never
    // crosses: it reads `subscription_plans` directly.
    const zeroSeats = { ...PLAN, maxAgentSeats: 0 };

    expect(planTenant(zeroSeats, PROFILES.demo, 0, false).users).toBe(0);

    // Not vacuous, and the other end of the same fix: a plan granting ONE seat
    // gets exactly one user. Flooring alone produced zero there — `1 * 0.5`
    // rounds down — so the smallest plan would never have appeared in the demo.
    expect(
      planTenant({ ...PLAN, maxAgentSeats: 1 }, PROFILES.demo, 0, false).users,
    ).toBe(1);

    // And the floor never beats the clamp: at every profile, a one-seat plan
    // holds one user and no more.
    for (const profile of Object.values(PROFILES)) {
      expect(
        planTenant({ ...PLAN, maxAgentSeats: 1 }, profile, 0, false).users,
      ).toBe(1);
    }
  });

  it('8. **`PROFILES` satisfies `Profile` with the readonly tuples `as const` produces**', () => {
    // A FORWARD guard: it cannot go red under this workspace's TypeScript
    // (6.0.3 accepts the mutable declaration too), and it is not
    // sabotage-verifiable for that reason. Its value is that the declaration
    // stops disagreeing with the values — five FIXMEs recorded a compiler that
    // did object.
    const profile: Profile = PROFILES.demo;

    expect(profile.seatFill).toHaveLength(2);
    expect(profile.seatFill[0]).toBeLessThan(profile.seatFill[1]);
  });

  it('9. **A non-numeric `--seed` is refused, not coerced**', () => {
    // `Number('abc')` is `NaN`, `faker.seed(NaN)` does not throw, and the run is
    // silently non-deterministic — losing the one property the flag exists to
    // control, in the one mode where nobody would notice.
    expect(() => parseArgs(['--seed=abc'])).toThrow(/--seed must be a number/);
    expect(() => parseArgs(['--seed='])).toThrow(/--seed must be a number/);

    // Not vacuous: a numeric seed parses, and the default applies with none.
    expect(parseArgs(['--seed=42']).seed).toBe(42);
    expect(parseArgs([]).seed).toBe(DEFAULT_SEED);
  });

  it('9a. **`--manifest` moves the manifest, relative to the repository root**', () => {
    // The load seed lives beside the demo's, and must not overwrite the
    // manifest the web e2e reads.
    expect(parseArgs([]).manifest).toBe(
      join(REPO, '.demo-seed', 'manifest.json'),
    );
    expect(
      parseArgs(['--manifest=test/load/.seed/manifest.json']).manifest,
    ).toBe(join(REPO, 'test/load/.seed/manifest.json'));
    expect(parseArgs(['--manifest=/tmp/m.json']).manifest).toBe('/tmp/m.json');
    expect(() => parseArgs(['--manifest='])).toThrow(/--manifest needs a path/);
  });

  it('9b. …and an unknown profile or step is refused by name', () => {
    expect(() => parseArgs(['--profile=huge'])).toThrow(/Unknown profile/);
    expect(() => parseArgs(['--only=notification'])).toThrow(/Unknown step/);

    // `notification` is refused specifically because that step does not exist:
    // Domain E rows are produced by consuming commands, and hand-writing them
    // means minting the `event_id`s that decide whether somebody was told.
    expect(parseArgs(['--only=ticket']).only).toBe('ticket');
  });

  describe('a dry run', () => {
    const CATALOG = [
      ['Starter', 5, 'prod_starter'],
      ['Free', 10, null],
      ['Pro', 25, 'prod_pro'],
    ].map(([name, maxAgentSeats, stripeProductId]) => ({
      ...FREE_TIER_ENTITLEMENTS,
      id: name,
      name,
      maxAgentSeats,
      stripeProductId,
    }));

    /** A Prisma client over arrays: what a step wrote, by table. */
    const standIn = (plans: unknown[] = CATALOG) => {
      const written: Record<string, Record<string, unknown>[]> = {};
      const table = (name: string) => {
        const rows = (written[name] ??= []);
        const add = (data: Record<string, unknown>) => {
          rows.push({ id: randomUUID(), ...data });
          return rows[rows.length - 1];
        };
        const addAll = ({ data }: { data: Record<string, unknown>[] }) =>
          Promise.resolve(data.map(add));
        return {
          create: ({ data }: { data: Record<string, unknown> }) =>
            Promise.resolve(add(data)),
          createMany: addAll,
          createManyAndReturn: addAll,
          update: () => Promise.resolve({}),
          count: () => Promise.resolve(1),
          findFirstOrThrow: () => Promise.resolve({ id: 'role' }),
          findMany: () => Promise.resolve(plans),
        };
      };
      const client: object = new Proxy(
        {},
        {
          get: (_, name: string) =>
            name === '$transaction'
              ? (work: (tx: object) => unknown) => work(client)
              : table(name),
        },
      );
      return { client, written };
    };

    const run = async (apply: boolean, plans?: unknown[]) => {
      const auth = standIn(plans);
      const ticket = standIn();
      const context = {
        manifest: { tenants: [] as ManifestTenant[] },
        profile: PROFILES.demo,
        apply,
        clients: { auth: auth.client, ticket: ticket.client },
      } as unknown as StepContext;
      const lines: string[] = [];
      for (const step of STEPS.filter((one) =>
        ['auth', 'ticket'].includes(one.service),
      )) {
        lines.push(...(await runStep(step, DEFAULT_SEED, context)));
      }
      return {
        // The slug is the one word an apply knows better.
        lines: lines.map((line) =>
          line.replace(/^(dry-run|org)-\S+ +/, 'slug '),
        ),
        planned: context.manifest.tenants.map((tenant) => tenant.planned),
        auth: auth.written,
        ticket: ticket.written,
      };
    };

    it('**prints what an apply at the same seed writes**', async () => {
      const dry = await run(false);
      const applied = await run(true);

      expect(dry.auth.organization ?? []).toEqual([]);
      expect(dry.lines).toEqual(applied.lines);
      expect(dry.planned).toEqual(applied.planned);

      // And the lines are what was written, not only what was said.
      const said = (pattern: RegExp) =>
        dry.lines.flatMap((line) => {
          const match = pattern.exec(line);
          return match ? [Number(match[1])] : [];
        });
      const per = (rows: Record<string, unknown>[]) =>
        applied.auth.organization.map(
          ({ id }) => rows.filter((row) => row.organizationId === id).length,
        );
      expect(said(/(\d+) users/)).toEqual(per(applied.auth.user));
      expect(said(/(\d+) tickets/)).toEqual(per(applied.ticket.ticket));
    });

    it('**says what is missing when the catalog holds only the Free plan**', async () => {
      const { lines } = await run(false, [CATALOG[1]]);

      expect(lines[0]).toContain('npm run plans:seed:apply');
      expect(lines[0]).toContain('STRIPE_SECRET_KEY');
      expect((await run(false)).lines.join()).not.toContain('plans:seed');
    });
  });

  it('The lifecycle spread includes a suspended and an offboarded tenant', () => {
    // A dashboard filter that excludes nothing is untested by a demo where
    // every tenant is ACTIVE.
    const tenants = Array.from({ length: PROFILES.demo.tenants }, (_, index) =>
      planTenant(PLAN, PROFILES.demo, index, index === 0),
    );

    expect(tenants.map((t) => t.status)).toContain(
      OrgStatus.SUSPENDED_PAST_DUE,
    );
    expect(tenants.some((t) => t.deleted)).toBe(true);
    expect(tenants.some((t) => t.entitlementsPinned)).toBe(true);
  });
});

describe('the files behind the demo documents', () => {
  it('turn through the PDF, the Word file and the Markdown, numbered from their second round', () => {
    expect(
      [0, 1, 2, 3, 4].map((index) => [
        fixtureFor(index).title,
        fixtureFor(index).fileType,
      ]),
    ).toEqual([
      ['Remote Work Policy.pdf', 'pdf'],
      ['New Starter Guide.docx', 'docx'],
      ['Expenses FAQ.md', 'md'],
      ['Remote Work Policy 2.pdf', 'pdf'],
      ['New Starter Guide 2.docx', 'docx'],
    ]);
  });

  it.each(DOCUMENT_FIXTURES.map((fixture) => [fixture.file]))(
    '%s is committed and is what its type says',
    (file) => {
      const bytes = readFileSync(join(__dirname, 'fixtures', file));
      const head = bytes.subarray(0, 4).toString('latin1');

      expect(bytes.length).toBeGreaterThan(100);
      if (file.endsWith('.pdf')) expect(head).toBe('%PDF');
      if (file.endsWith('.docx')) expect(head).toBe('PK\u0003\u0004');
    },
  );
});

describe('a ticket’s history, as the dashboards count it', () => {
  const tenant = {
    organizationId: 'org',
    adminUserId: 'admin',
    agentIds: ['admin', 'agent'],
    departmentIds: ['dept'],
  } as ManifestTenant;
  const ticket = (status: string, source: string, authorId = 'admin') => ({
    id: 't',
    authorId,
    status,
    source,
    createdAt: new Date(Date.now() - 86_400_000),
  });

  beforeEach(() => faker.seed(1));

  it('leaves a chat that resolved on its own with no person: deflected', () => {
    const history = historyFor(tenant, ticket('RESOLVED', 'CHAT'), 0);

    expect(history.update.currentAssigneeId).toBeNull();
    expect(history.assignment).toBeNull();
    expect(history.update.resolvedAt).toBeInstanceOf(Date);
    expect(history.messages.map((message) => message.isAiGenerated)).toEqual([
      true,
    ]);
  });

  it('**the assistant’s answer says what kind it is**, as a stored one does', () => {
    const kinds = (status: string) =>
      Array.from(
        { length: 60 },
        (_, index) =>
          historyFor(tenant, ticket(status, 'CHAT'), index).messages[0],
      ).map((message) => {
        expect(message.citations).toEqual([]);
        return message.answerStatus;
      });

    // Resolved with no person: it answered. Handed to one: it had nothing.
    expect(new Set(kinds('RESOLVED'))).toEqual(new Set(['DOC_ANSWER']));
    expect(new Set(kinds('ESCALATED'))).toEqual(new Set(['DOC_MISSING']));
    expect(new Set(kinds('NEW'))).toEqual(
      new Set(['DOC_ANSWER', 'GREETING', 'REFUSED']),
    );
  });

  it('gives an escalated ticket an agent who isn’t its author, and a reply', () => {
    const history = historyFor(tenant, ticket('ESCALATED', 'WEB'), 0);

    expect(history.update.currentAssigneeId).toBe('agent');
    expect(history.update.escalatedAt).toBeInstanceOf(Date);
    expect(history.assignment?.assignedToId).toBe('agent');
    expect(history.messages.map((message) => message.senderId)).toEqual([
      'agent',
    ]);
  });

  it('puts nothing in the future', () => {
    const fresh = { ...ticket('CLOSED', 'WEB'), createdAt: new Date() };
    const history = historyFor(tenant, fresh, 1);
    const times = [
      history.update.resolvedAt,
      history.assignment?.assignedAt,
      ...history.messages.map((message) => message.createdAt),
    ] as Date[];

    for (const time of times) {
      expect(time.getTime()).toBeLessThanOrEqual(Date.now());
    }
  });
});

describe('seedPassword', () => {
  it("is the repository's without SEED_DEMO_PASSWORD", () => {
    expect(seedPassword({})).toBe(DEMO_PASSWORD);
    expect(seedPassword({ SEED_DEMO_PASSWORD: '' })).toBe(DEMO_PASSWORD);
  });

  it('is SEED_DEMO_PASSWORD when it is strong enough', () => {
    expect(seedPassword({ SEED_DEMO_PASSWORD: 'Tunnel-Lantern-42' })).toBe(
      'Tunnel-Lantern-42',
    );
  });

  it('refuses a weak one, naming what it lacks', () => {
    expect(() => seedPassword({ SEED_DEMO_PASSWORD: 'short1!A' })).toThrow(
      'SEED_DEMO_PASSWORD needs at least 12 characters.',
    );
    expect(() =>
      seedPassword({ SEED_DEMO_PASSWORD: 'alllowercaseletters' }),
    ).toThrow(/an uppercase letter, a number, a symbol/);
  });
});

describe('the --apply guards', () => {
  const seeded = { organizations: 5, previousSeed: DEFAULT_SEED };
  const args = (...argv: string[]) => parseArgs(argv);

  it('**`--only` of a step that mints no tenants** passes on the database the seed just filled, without `--force`', () => {
    expect(
      applyRefusal(args('--apply', '--only=analytics'), seeded),
    ).toBeNull();
    expect(applyRefusal(args('--apply', '--only=ticket'), seeded)).toBeNull();
  });

  it('**a full run, or `--only=auth`,** is still refused on a populated database', () => {
    expect(applyRefusal(args('--apply'), seeded)).toMatch(/ADDITIVE/u);
    expect(applyRefusal(args('--apply', '--only=auth'), seeded)).toMatch(
      /ADDITIVE/u,
    );
  });

  it('**`--force` at the previous run’s seed** is still refused, and passes at another', () => {
    expect(applyRefusal(args('--apply', '--force'), seeded)).toMatch(
      /regenerate/u,
    );
    expect(
      applyRefusal(args('--apply', '--force', '--seed=7'), seeded),
    ).toBeNull();
  });

  it('**a dry run** is never refused', () => {
    expect(applyRefusal(args(), seeded)).toBeNull();
  });

  it('**the steps that would double their rows** say so: ticket and ingestion, not auth or analytics', () => {
    expect(
      STEPS.filter((step) => step.existingRows).map((step) => step.service),
    ).toEqual(['ticket', 'ingestion']);
  });

  it('**a second `--only` run of such a step** is refused, naming it; the first passes', () => {
    expect(rerunRefusal('ticket', 0)).toBeNull();
    expect(rerunRefusal('ticket', 152)).toBe(
      "The ticket step already wrote 152 row(s) for the manifest's tenants; running it again would double them. Reset with 'npm run db:reset' and seed again.",
    );
  });
});

describe('the plans a demo tenant may be on', () => {
  it('are the catalog: Free and the plans sold through Stripe, never an assigned or stray one', () => {
    const rows = [
      { name: 'Starter', stripeProductId: 'prod_starter' },
      { name: 'Free', stripeProductId: null },
      { name: 'Team 1797000000000', stripeProductId: null },
      { name: 'Load test', stripeProductId: null },
      { name: 'Pro', stripeProductId: 'prod_pro' },
    ];

    expect(catalogPlans(rows).map((plan) => plan.name)).toEqual([
      'Starter',
      'Free',
      'Pro',
    ]);
  });
});
