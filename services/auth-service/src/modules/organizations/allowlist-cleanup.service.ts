import { Injectable } from '@nestjs/common';
import { AuditAction, AuditResourceType } from '@synapsedesk/contracts';
import { extractEmailDomain } from '@synapsedesk/core';
import { AuditPublisher } from '@synapsedesk/nest-common';
import { PUBLIC_EMAIL_DOMAINS } from '../../common/configs/app.config';
import { PrismaService } from '../prisma/prisma.service';

/** One organization's allowlist, as the cleanup finds it. */
export interface AllowlistDrop {
  organizationId: string;
  slug: string;
  kept: string[];
  dropped: string[];
}

/** Who the audit trail names for the change: this process, not a person. */
export const ALLOWLIST_CLEANUP_ORIGIN = 'auth-service allowlist cleanup';

/**
 * Takes off every allowlist the domains its tenant hasn't proved it owns.
 *
 * The rule settings applies to a domain an admin adds (`provenDomains`), run
 * once over what was allowed before it: a domain stays only while a verified
 * member holding `organization.update` has an address on it, and a public
 * domain never stays. Allowlists written before the rule (a founder's own
 * domain, unproven; a domain an admin typed) are what it finds.
 *
 * **A dry run unless `apply`:** it reports what it would drop and writes
 * nothing. With `apply`, each organization's list is rewritten and one
 * `ORGANIZATION_SETTINGS_UPDATED` audit row records it, before and after, with
 * the system as the actor. The gateway caches organizations, so its settings
 * screen can show the old list until that cache expires; sign-up reads the
 * database and stops joining at once.
 *
 * @example await cleanup.run(false) // [{ organizationId, slug, kept: ['acme.com'], dropped: ['evil.com'] }]
 */
@Injectable()
export class AllowlistCleanup {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditPublisher,
  ) {}

  async run(apply: boolean): Promise<AllowlistDrop[]> {
    const organizations = await this.prisma
      .unscoped('cross-tenant job')
      .organization.findMany({
        where: {
          deletedAt: null,
          NOT: { allowedEmailDomains: { isEmpty: true } },
        },
        select: {
          id: true,
          slug: true,
          allowedEmailDomains: true,
          users: {
            where: {
              deletedAt: null,
              isEmailVerified: true,
              roles: {
                some: {
                  permissions: { some: { code: 'organization.update' } },
                },
              },
            },
            select: { email: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      });

    const drops: AllowlistDrop[] = [];
    for (const organization of organizations) {
      const proved = new Set(
        organization.users.map(({ email }) => extractEmailDomain(email)),
      );
      const kept = organization.allowedEmailDomains.filter(
        (domain) => proved.has(domain) && !PUBLIC_EMAIL_DOMAINS.has(domain),
      );
      const dropped = organization.allowedEmailDomains.filter(
        (domain) => !kept.includes(domain),
      );
      if (dropped.length === 0) continue;
      drops.push({
        organizationId: organization.id,
        slug: organization.slug,
        kept,
        dropped,
      });
      if (!apply) continue;

      await this.prisma.unscoped('cross-tenant job').organization.update({
        where: { id: organization.id },
        data: { allowedEmailDomains: kept },
      });
      this.audit.recordSystem({
        organizationId: organization.id,
        origin: ALLOWLIST_CLEANUP_ORIGIN,
        action: AuditAction.ORGANIZATION_SETTINGS_UPDATED,
        resourceType: AuditResourceType.ORGANIZATION,
        resourceId: organization.id,
        metadata: {
          before: { allowedEmailDomains: organization.allowedEmailDomains },
          after: { allowedEmailDomains: kept },
        },
      });
    }
    return drops;
  }
}
