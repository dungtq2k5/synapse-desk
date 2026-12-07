/**
 * @file The load seed: `seed:demo`'s `large` profile beside the demo's seed,
 * once, and the accounts file k6 reads.
 *
 * **Additive, never a wipe.** The load tenants are seeded with their own faker
 * seed and their own manifest (`test/load/.seed/manifest.json`, gitignored), so
 * `.demo-seed/manifest.json` (what the web e2e reads) still describes the demo.
 * A later run reuses the seed when the manifest's organizations are still in
 * the database, and refuses one that names organizations the database lacks.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { OrgStatus } from '@synapsedesk/contracts';
import { openClients } from '../../scripts/seed-demo/clients';
import { readManifest } from '../../scripts/seed-demo/manifest';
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
    agents: Account[];
    requesters: (Account & { ticketIds: string[] })[];
    /** Workable tickets with their department, for an agent to open, answer and assign. */
    tickets: { id: string; departmentId: string; requesterId: string }[];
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
      tenants.push({
        organizationId: tenant.organizationId,
        slug: tenant.slug,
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
