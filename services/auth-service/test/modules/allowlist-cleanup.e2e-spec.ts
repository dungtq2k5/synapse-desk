import { AuditAction, AuditResourceType } from '@synapsedesk/contracts';
import { E2eFixture, bootstrapE2eTest } from '../utils';
import { seedTenantWithUser } from '../factories';
import {
  ALLOWLIST_CLEANUP_ORIGIN,
  AllowlistCleanup,
} from '../../src/modules/organizations/allowlist-cleanup.service';

describe('Allowlist cleanup (e2e)', () => {
  let fx: E2eFixture;
  let cleanup: AllowlistCleanup;

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    cleanup = fx.moduleRef.get(AllowlistCleanup);
  });

  beforeEach(() => fx.reset());

  afterAll(() => fx.close());

  /** A tenant whose one admin (`organization.update`) is `email`. */
  const tenant = (
    email: string,
    allowedEmailDomains: string[],
    isEmailVerified = true,
  ) =>
    seedTenantWithUser(fx.prisma, {
      permissionCodes: ['organization.update'],
      organization: { allowedEmailDomains },
      user: { email, isEmailVerified },
    });

  const domainsOf = async (organizationId: string) =>
    (
      await fx.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
      })
    ).allowedEmailDomains;

  it('a dry run lists each unproven domain and changes nothing; --apply drops it, with its audit row; a proven one stays', async () => {
    const mixed = await tenant('admin@acme.test', [
      'acme.test',
      'evil.test',
      'gmail.com',
    ]);
    const unverified = await tenant(
      'founder@fresh.test',
      ['fresh.test'],
      false,
    );
    const proven = await tenant('admin@proven.test', ['proven.test']);
    // Proved by its admin's address, and still dropped: public.
    const onGmail = await tenant('admin@gmail.com', ['gmail.com']);

    const listed = await cleanup.run(false);

    expect(listed).toEqual([
      {
        organizationId: mixed.org.id,
        slug: mixed.org.slug,
        kept: ['acme.test'],
        dropped: ['evil.test', 'gmail.com'],
      },
      {
        organizationId: unverified.org.id,
        slug: unverified.org.slug,
        kept: [],
        dropped: ['fresh.test'],
      },
      {
        organizationId: onGmail.org.id,
        slug: onGmail.org.slug,
        kept: [],
        dropped: ['gmail.com'],
      },
    ]);
    expect(await domainsOf(mixed.org.id)).toEqual([
      'acme.test',
      'evil.test',
      'gmail.com',
    ]);
    expect(fx.audit.recordSystem).not.toHaveBeenCalled();

    expect(await cleanup.run(true)).toEqual(listed);

    expect(await domainsOf(mixed.org.id)).toEqual(['acme.test']);
    expect(await domainsOf(unverified.org.id)).toEqual([]);
    expect(await domainsOf(proven.org.id)).toEqual(['proven.test']);
    expect(fx.audit.recordSystem).toHaveBeenCalledTimes(3);
    expect(fx.audit.recordSystem).toHaveBeenCalledWith({
      organizationId: mixed.org.id,
      origin: ALLOWLIST_CLEANUP_ORIGIN,
      action: AuditAction.ORGANIZATION_SETTINGS_UPDATED,
      resourceType: AuditResourceType.ORGANIZATION,
      resourceId: mixed.org.id,
      metadata: {
        before: {
          allowedEmailDomains: ['acme.test', 'evil.test', 'gmail.com'],
        },
        after: { allowedEmailDomains: ['acme.test'] },
      },
    });

    // Run again: nothing left to drop.
    expect(await cleanup.run(true)).toEqual([]);
  });

  it('a verified member without organization.update proves nothing', async () => {
    const t = await seedTenantWithUser(fx.prisma, {
      permissionCodes: ['ticket.read.all'],
      organization: { allowedEmailDomains: ['member.test'] },
      user: { email: 'agent@member.test', isEmailVerified: true },
    });

    expect((await cleanup.run(false)).map(({ dropped }) => dropped)).toEqual([
      ['member.test'],
    ]);
    expect(await domainsOf(t.org.id)).toEqual(['member.test']);
  });
});
