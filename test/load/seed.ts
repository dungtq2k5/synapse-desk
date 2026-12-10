/**
 * @file The load seed: `seed:demo`'s `large` profile beside the demo's seed,
 * once, and the accounts file k6 reads.
 *
 * **Additive, never a wipe.** The load tenants are seeded with their own faker
 * seed and their own manifest (`test/load/.seed/manifest.json`, gitignored), so
 * `.demo-seed/manifest.json` (what the web e2e reads) still describes the demo.
 * A later run reuses the seed when the manifest's organizations are still in
 * the database, and refuses one that names organizations the database lacks.
 *
 * **Then a top-up** (`topUp`), because `large`'s tenants hold too few people:
 * most plans grant 1–2 seats, and every live user takes one (agents and
 * requesters alike, `seatsInUse`). The ACTIVE load tenants move onto one
 * non-Stripe plan, "Load test" (Pro's limits), created and assigned through
 * the platform API as a Super Admin, the way production sets a plan; then
 * agents, requesters and open tickets are added within its seats. Both are
 * recorded in the manifest and done once.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  OrgStatus,
  SystemRoleName,
  TicketStatus,
} from '@synapsedesk/contracts';
import {
  createUser,
  findSystemRole,
} from '../../services/auth-service/test/factories';
import {
  buildMessage,
  buildTenant,
  buildTicket,
} from '../../services/ticket-service/test/factories';
import { openClients } from '../../scripts/seed-demo/clients';
import {
  readManifest,
  writeManifest,
  type Manifest,
} from '../../scripts/seed-demo/manifest';
import { signIn as signInAsSuperAdmin } from '../../scripts/seed-demo/super-admin';
import { seedPassword } from '../../scripts/seed-demo/steps/auth.step';
import { REPO_ROOT } from '../system/utils/services';

export const SEED_DIR = join(REPO_ROOT, 'test/load/.seed');
const MANIFEST = join(SEED_DIR, 'manifest.json');
/** k6's input, mounted into its container beside the scripts. */
export const ACCOUNTS = join(SEED_DIR, 'accounts.json');

/** Not the demo's seed (`DEFAULT_SEED`), so the tenants' slugs differ. */
const LOAD_SEED = 7_100;

/** Statuses a requester can still write on, and an agent can still work. */
const WORKABLE = ['NEW', 'OPEN', 'PENDING_AGENT', 'ESCALATED'];

export type Account = { id: string; email: string };

/** What a scenario draws its people and tickets from. */
export type Accounts = {
  password: string;
  tenants: {
    organizationId: string;
    slug: string;
    /** The tenant's admin (one of `agents`), who may upload documents. */
    adminId: string;
    agents: Account[];
    requesters: (Account & { ticketIds: string[] })[];
    /** Workable tickets with their department, for an agent to open, answer and assign. */
    tickets: { id: string; departmentId: string; requesterId: string }[];
    /**
     * Opening sentences of the tenant's own organization-wide document chunks,
     * for the AI scenario's questions: the seeded text is lorem ipsum, so a
     * question has to quote it to retrieve anything.
     */
    phrases: string[];
  }[];
};

/**
 * Seeds the load tenants unless their manifest already describes this
 * database. Runs while the stack is up, as `ensureSeeded` does: the seed's
 * analytics step asks the gateway, and the fake Stripe answers from this
 * process, so the child is awaited without blocking it.
 */
export async function ensureLoadSeed(): Promise<void> {
  if (existsSync(MANIFEST)) {
    await assertManifestPresent();
    console.log('Load seed: reusing test/load/.seed/manifest.json');
    return;
  }
  console.log('Load seed: seed:demo --profile=large, beside the demo seed');
  const { stdout, stderr } = await promisify(execFile)(
    'npm',
    [
      'run',
      'seed:demo',
      '--',
      '--apply',
      '--profile=large',
      '--force',
      `--seed=${LOAD_SEED}`,
      `--manifest=${MANIFEST}`,
    ],
    { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 },
  );
  process.stdout.write(stdout);
  process.stderr.write(stderr);
}

/** Agents per ACTIVE load tenant, the admin included: about 100 across 30 tenants. */
const AGENTS = 4;
/** Requesters per tenant: about 200 across 30. */
const REQUESTERS = 7;
/** Open tickets each requester raised. */
const TICKETS_EACH = 2;

/** The plan the load tenants share: Pro's limits, sold through no one. */
const LOAD_PLAN = {
  name: 'Load test',
  maxAgentSeats: 25,
  maxStorageBytes: 53_687_091_200,
  monthlyAiTokenBudget: 10_000_000,
  aiModelTier: 'QUALITY',
  maxDocumentBytes: 26_214_400,
  maxAttachmentBytes: 5_242_880,
  maxDocumentUploads: 10_000,
  maxAnalyticsRangeDays: 180,
};

/** The manifest, with what the top-up recorded. */
type LoadManifest = Manifest & {
  load?: { planId?: string; toppedUp?: string[] };
};

/**
 * Gives every ACTIVE load tenant the "Load test" plan and its people, once
 * per tenant: the plan's id and each finished tenant are written to the
 * manifest as they're done, so an interrupted top-up resumes and a later run
 * skips it. Refuses rather than end a tenant past its seats.
 */
export async function topUp(): Promise<void> {
  const manifest = readManifest(MANIFEST) as LoadManifest;
  manifest.load ??= {};
  const clients = openClients();
  try {
    const active = new Set(
      (
        await clients.auth.organization.findMany({
          where: {
            id: { in: manifest.tenants.map((t) => t.organizationId) },
            deletedAt: null,
            status: OrgStatus.ACTIVE,
          },
          select: { id: true },
        })
      ).map((o) => o.id),
    );
    const done = new Set(manifest.load.toppedUp ?? []);
    const pending = manifest.tenants.filter(
      (t) => active.has(t.organizationId) && !done.has(t.organizationId),
    );
    if (pending.length === 0) {
      console.log('Load top-up: done on an earlier run');
      return;
    }

    const call = await signInAsSuperAdmin();
    if (!manifest.load.planId) {
      const plan = (await call('/platform/plans', LOAD_PLAN)) as { id: string };
      manifest.load.planId = plan.id;
      writeManifest(manifest, MANIFEST);
    }

    const agentRole = await findSystemRole(
      clients.auth,
      SystemRoleName.SUPPORT_AGENT,
    );
    const passwordHash = (
      await clients.auth.user.findUniqueOrThrow({
        where: { id: pending[0].adminUserId },
        select: { passwordHash: true },
      })
    ).passwordHash;

    for (const tenant of pending) {
      await call(`/platform/organizations/${tenant.organizationId}/plan`, {
        planId: manifest.load.planId,
        reason: 'Load tests: room for their agents and requesters',
      });
      const agentIds = tenant.agentIds ?? [tenant.adminUserId];
      const requesterIds = tenant.userIds.filter(
        (id) => !agentIds.includes(id),
      );
      const addAgents = Math.max(0, AGENTS - agentIds.length);
      const addRequesters = Math.max(0, REQUESTERS - requesterIds.length);
      if (
        tenant.userIds.length + addAgents + addRequesters >
        LOAD_PLAN.maxAgentSeats
      ) {
        throw new Error(
          `${tenant.slug} would hold ${tenant.userIds.length + addAgents + addRequesters} people, past the plan's ${LOAD_PLAN.maxAgentSeats} seats`,
        );
      }

      const newUser = async (kind: string, n: number) =>
        (
          await createUser(clients.auth, {
            organizationId: tenant.organizationId,
            passwordHash,
            email: `load-${kind}-${n}@${tenant.slug}.demo.test`,
          })
        ).id;
      for (let n = 0; n < addAgents; n++) {
        const id = await newUser('agent', n);
        await clients.auth.user.update({
          where: { id },
          data: { roles: { connect: { id: agentRole.id } } },
        });
        agentIds.push(id);
        tenant.userIds.push(id);
      }
      const newRequesters: string[] = [];
      for (let n = 0; n < addRequesters; n++) {
        const id = await newUser('user', n);
        newRequesters.push(id);
        tenant.userIds.push(id);
      }
      tenant.agentIds = agentIds;

      // Open tickets for every requester, new and old, each with its opening
      // message: the agents' queue and the requesters' own requests.
      const tickets = [...requesterIds, ...newRequesters].flatMap((userId) =>
        Array.from({ length: TICKETS_EACH }, (_, n) =>
          buildTicket(
            buildTenant({
              organizationId: tenant.organizationId,
              userId,
              agentId: tenant.adminUserId,
              departmentId: tenant.departmentIds[0],
            }),
            {
              status: n === 0 ? TicketStatus.NEW : TicketStatus.OPEN,
              currentDepartmentId: tenant.departmentIds[0],
            },
          ),
        ),
      );
      const written = await clients.ticket.ticket.createManyAndReturn({
        data: tickets,
        select: { id: true, authorId: true, createdAt: true },
      });
      await clients.ticket.ticketMessage.createMany({
        data: written.map((ticket) =>
          buildMessage(ticket.id, {
            senderId: ticket.authorId,
            createdAt: ticket.createdAt,
          }),
        ),
      });

      manifest.load.toppedUp = [...done.add(tenant.organizationId)];
      writeManifest(manifest, MANIFEST);
    }
    console.log(
      `Load top-up: ${pending.length} tenants on "${LOAD_PLAN.name}"`,
    );
  } finally {
    await clients.close();
  }
}

/** A manifest naming organizations this database lacks is from another database. */
async function assertManifestPresent(): Promise<void> {
  const ids = readManifest(MANIFEST).tenants.map((t) => t.organizationId);
  const clients = openClients();
  try {
    const found = await clients.auth.organization.count({
      where: { id: { in: ids } },
    });
    if (found !== ids.length) {
      throw new Error(
        `test/load/.seed/manifest.json names ${ids.length} organizations and the dev database holds ${found} of them. Delete test/load/.seed/ to seed again.`,
      );
    }
  } finally {
    await clients.close();
  }
}

/**
 * The accounts file: per live tenant, its agents (the admin and the agents the
 * manifest names), its requesters with their workable tickets, and those
 * tickets with their department.
 */
export async function writeAccounts(): Promise<Accounts> {
  const manifest = readManifest(MANIFEST);
  const clients = openClients();
  try {
    const organizations = await clients.auth.organization.findMany({
      where: {
        id: { in: manifest.tenants.map((t) => t.organizationId) },
        deletedAt: null,
        status: OrgStatus.ACTIVE,
      },
      select: { id: true },
    });
    const live = new Set(organizations.map((o) => o.id));
    const tenants: Accounts['tenants'] = [];

    for (const tenant of manifest.tenants) {
      if (!live.has(tenant.organizationId)) continue;
      const users = await clients.auth.user.findMany({
        where: { id: { in: tenant.userIds }, deletedAt: null },
        select: { id: true, email: true },
      });
      const tickets = await clients.ticket.ticket.findMany({
        where: {
          organizationId: tenant.organizationId,
          deletedAt: null,
          status: { in: WORKABLE },
          currentDepartmentId: { not: null },
        },
        select: { id: true, authorId: true, currentDepartmentId: true },
      });
      const agentIds = new Set(tenant.agentIds ?? [tenant.adminUserId]);
      const agents = users.filter((u) => agentIds.has(u.id));
      const requesters = users
        .filter((u) => !agentIds.has(u.id))
        .map((u) => ({
          ...u,
          ticketIds: tickets
            .filter((t) => t.authorId === u.id)
            .map((t) => t.id),
        }))
        .filter((u) => u.ticketIds.length > 0);
      if (agents.length === 0 || requesters.length === 0) continue;
      const chunks = await clients.ingestion.documentChunk.findMany({
        where: {
          organizationId: tenant.organizationId,
          isOrganizationWide: true,
          isDeleted: false,
          isStaged: false,
        },
        select: { contentText: true },
        take: 5,
      });
      tenants.push({
        phrases: chunks.map((c) => c.contentText.split('. ')[0]),
        organizationId: tenant.organizationId,
        slug: tenant.slug,
        adminId: tenant.adminUserId,
        agents,
        requesters,
        tickets: tickets.map((t) => ({
          id: t.id,
          departmentId: t.currentDepartmentId as string,
          requesterId: t.authorId,
        })),
      });
    }

    if (tenants.length === 0) {
      throw new Error(
        'The load seed has no live tenant with an agent and a requester holding a workable ticket.',
      );
    }
    const accounts: Accounts = { password: seedPassword(), tenants };
    mkdirSync(SEED_DIR, { recursive: true });
    writeFileSync(ACCOUNTS, JSON.stringify(accounts));
    return accounts;
  } finally {
    await clients.close();
  }
}
