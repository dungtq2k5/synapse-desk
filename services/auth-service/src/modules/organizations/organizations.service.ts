import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  CallerContext,
  CompleteOnboardingRequest,
  DeleteOrganizationRequest,
  DeleteOrganizationResponse,
  GetOrganizationStatusRequest,
  OrganizationStatusResponse,
  OnboardingResponse,
  OrganizationResponse,
  OrganizationSettingsResponse,
  ListOrganizationCyclesRequest,
  ListOrganizationCyclesResponse,
  ListOrganizationTimezonesRequest,
  ListOrganizationTimezonesResponse,
  OrganizationEntitlementsResponse,
  OrganizationUsageResponse,
  toProtoTimestamp,
  UpdateOrganizationRequest,
  UpdateOrganizationSettingsRequest,
  toProtoAiModelTier,
  toProtoOrgStatus,
  OrgStatus as ProtoOrgStatus,
  type GetInboundTokenRequest,
  type IssueInboundTokenResponse,
  type RevokeInboundTokenResponse,
  type GetInboundTokenResponse,
  type ResolveOrgByInboundTokenRequest,
  type ResolveOrgByInboundTokenResponse,
  type ResolveTenantAuditNamesRequest,
  type ResolveTenantAuditNamesResponse,
} from '@synapsedesk/grpc-proto';
import {
  AuditAction,
  AuditResourceType,
  EmailTemplateName,
  InvitationStatus,
  OrgStatus,
  OrgStatusSource,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_DOCUMENT_BYTES,
  quotaCounterKey,
  UsageUnavailableReason,
  systemContext,
} from '@synapsedesk/contracts';
import {
  extractEmailDomain,
  isUniqueConstraintViolation,
  withHttpStatus,
} from '@synapsedesk/core';
import {
  auditChanges,
  AuditPublisher,
  formatErrorMsg,
  generateInboundToken,
  requireActor,
  requireTenant,
  LimitAlertPublisher,
} from '@synapsedesk/nest-common';
import {
  type AnyTransaction,
  PrismaService,
  type ScopedClient,
} from '../prisma/prisma.service';
import { LIMIT_ALERT_REDIS } from '../limit-alerts/limit-alerts.module';
import { SessionsService } from '../sessions/sessions.service';
import { NotificationPublisher } from '../notifications/notification-publisher.service';
import { Organization, Prisma } from '../../generated/prisma/client';
import {
  DOMAIN_PATTERN,
  PUBLIC_EMAIL_DOMAINS,
  SLUG_PATTERN,
} from '../../common/configs/app.config';
import { toOrganizationResponse } from './organization.mapper';
import { OrganizationStatusPublisher } from './organization-status.publisher';

/** A slug taken by another organization (the profile's "address"). */
export const SLUG_TAKEN_MESSAGE =
  'That address is already taken by another organization.';

/** A domain taken by another organization. */
export const DOMAIN_TAKEN_MESSAGE =
  'That domain is already used by another organization.';

/**
 * The 409 for an organization write that hit a unique index, naming the field
 * from the index it violated, so the page can put the error under it. `null`
 * for any other error.
 */
export function organizationConflict(error: unknown): RpcException | null {
  if (!isUniqueConstraintViolation(error)) return null;
  return new RpcException({
    code: status.ALREADY_EXISTS,
    message: isUniqueConstraintViolation(error, 'organizations_domain_key')
      ? DOMAIN_TAKEN_MESSAGE
      : SLUG_TAKEN_MESSAGE,
  });
}

/** The admin's refusal at the seat limit: inviting, adding or restoring someone. */
export const NO_SEATS_MESSAGE =
  'No seats left. Revoke a pending invitation or change the plan to add people.';

/** The invitee's refusal at the seat limit, accepting an invitation. */
export const NO_SEATS_TO_JOIN_MESSAGE =
  'This organization has no free seats right now. Ask the person who invited you to free a seat, then try again. Your invitation still works.';

/**
 * A seat refusal: a plan limit, so 402 like storage and the document count.
 * The marker carries the status across the gRPC hop and the gateway forwards
 * the sentence. Not 429, the rate limit's ("try again soon" is wrong here).
 */
export function noSeats(message: string): RpcException {
  return new RpcException({
    code: status.RESOURCE_EXHAUSTED,
    message: withHttpStatus(402, message),
  });
}

@Injectable()
export class OrganizationsService {
  private readonly logger = new Logger(OrganizationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditPublisher,
    private readonly sessionsService: SessionsService,
    private readonly notifications: NotificationPublisher,
    private readonly limitAlerts: LimitAlertPublisher,
    // The Redis the AI allowance counter lives in (`quota:{org}:{cycle}`): the
    // same address and database every service that charges it uses.
    @Inject(LIMIT_ALERT_REDIS) private readonly redis: Redis,
    private readonly statusPublisher: OrganizationStatusPublisher,
  ) {}

  async getCurrentOrganization(
    context: CallerContext,
  ): Promise<OrganizationResponse> {
    return toOrganizationResponse(await this.load(context));
  }

  /**
   * Names for the tenant audit log's ids, deleted rows included: the trail
   * outlives what it names. Every read is scoped to the caller's organization
   * (roles also include the global system roles, plans are global), so an id
   * from elsewhere is left out like an id with no row.
   */
  async resolveTenantAuditNames(
    request: ResolveTenantAuditNamesRequest,
    context: CallerContext,
  ): Promise<ResolveTenantAuditNamesResponse> {
    const organizationId = requireTenant(context);
    const [users, departments, roles, invitations, organizations, plans] =
      await Promise.all([
        this.prisma.scoped(context).user.findMany({
          where: { id: { in: request.userIds } },
          select: { id: true, fullName: true },
        }),
        this.prisma.scoped(context).department.findMany({
          where: { id: { in: request.departmentIds } },
          select: { id: true, name: true },
        }),
        this.prisma.scoped(context).role.findMany({
          // Own and shared roles: the scoped client's rule for roles.
          where: { id: { in: request.roleIds } },
          select: { id: true, name: true },
        }),
        this.prisma.scoped(context).userInvitation.findMany({
          where: { id: { in: request.invitationIds } },
          select: { id: true, email: true },
        }),
        this.prisma.scoped(context).organization.findMany({
          where: {
            id: {
              in: request.organizationIds.filter((id) => id === organizationId),
            },
          },
          select: { id: true, name: true },
        }),
        this.prisma.scoped(context).subscriptionPlan.findMany({
          where: { id: { in: request.planIds } },
          select: { id: true, name: true },
        }),
      ]);
    const named = (rows: { id: string; name: string }[]) =>
      Object.fromEntries(rows.map((row) => [row.id, row.name]));
    return {
      users: Object.fromEntries(users.map((row) => [row.id, row.fullName])),
      departments: named(departments),
      roles: named(roles),
      invitations: Object.fromEntries(
        invitations.map((row) => [row.id, row.email]),
      ),
      organizations: named(organizations),
      plans: named(plans),
    };
  }

  /**
   * The tenant behind an inbound support address.
   *
   * **Absent rather than an exception for an unroutable token**, and the
   * distinction is load-bearing: the caller must drop unroutable mail with a
   * 200 (so the provider stops) while letting an infrastructure failure
   * propagate (so the provider retries). A thrown NOT_FOUND is
   * indistinguishable from auth-service being unreachable, and the two need
   * opposite answers.
   *
   * **No caller context, deliberately.** The webhook has no user — it holds a
   * verified Resend webhook signature. The token is the lookup key and grants nothing
   * beyond naming a tenant, which is why it can be a public mail address.
   *
   * A soft-deleted tenant does not resolve. Mail addressed to a deleted
   * workspace is as unroutable as mail to a token nobody was issued.
   */
  async resolveOrgByInboundToken(
    request: ResolveOrgByInboundTokenRequest,
  ): Promise<ResolveOrgByInboundTokenResponse> {
    const token = request.inboundToken?.trim().toLowerCase();

    // An empty token would otherwise match a row whose column is empty rather
    // than null, which is a routing accident waiting for a bad migration.
    if (!token) {
      return {
        organizationId: undefined,
        status: ProtoOrgStatus.ORG_STATUS_UNSPECIFIED,
        // ZERO, not the platform ceiling. No tenant resolved, so there is no
        // grant to report; a caller that reads this field without checking
        // `organizationId` first refuses every attachment rather than
        // admitting one at the widest limit on the platform.
        maxAttachmentBytes: 0,
      };
    }

    const organization = await this.prisma
      .unscoped('before a tenant')
      .organization.findFirst({
        where: { inboundToken: token, deletedAt: null },
        select: {
          id: true,
          status: true,
          // The attachment ceilings RIDE this lookup rather than costing the mail
          // path a second call. It already resolves the tenant, and inbound mail
          // is the one attachment surface anyone who knows the address can reach.
          maxAttachmentBytesOverride: true,
          maxAttachmentsPerMessageOverride: true,
          // The plan grant rides too. A tenant on a plan that narrows
          // attachments must see that narrowing on the mail path as well —
          // otherwise the cheapest plan gets the widest surface.
          maxAttachmentBytes: true,
        },
      });

    if (!organization) {
      return {
        organizationId: undefined,
        status: ProtoOrgStatus.ORG_STATUS_UNSPECIFIED,
        // ZERO, not the platform ceiling. No tenant resolved, so there is no
        // grant to report; a caller that reads this field without checking
        // `organizationId` first refuses every attachment rather than
        // admitting one at the widest limit on the platform.
        maxAttachmentBytes: 0,
      };
    }

    // The status travels back so the caller can tell "no such tenant" from
    // "suspended" in its logs. Whether a suspended tenant may receive mail is
    // the caller's decision, not this lookup's.
    return {
      organizationId: organization.id,
      status: toProtoOrgStatus(organization.status),
      maxAttachmentBytes: Number(organization.maxAttachmentBytes),
      // `?? undefined`, never `?? 0` — absent means the tenant configured
      // nothing and the caller falls through to the platform ceiling.
      maxAttachmentBytesOverride:
        organization.maxAttachmentBytesOverride === null
          ? undefined
          : Number(organization.maxAttachmentBytesOverride),
      maxAttachmentsPerMessageOverride:
        organization.maxAttachmentsPerMessageOverride ?? undefined,
    };
  }

  /**
   * The tenant's inbound token, for building `Reply-To`.
   *
   * The reverse of `resolveOrgByInboundToken`, and it needs no caller context
   * for the same reason: the token is a public mail address, not a credential.
   */
  async getInboundToken(
    request: GetInboundTokenRequest,
  ): Promise<GetInboundTokenResponse> {
    // Guarded before Prisma, like its two siblings. Without this an empty id
    // reaches the query as `undefined`, Prisma raises a validation error, and
    // Nest wraps it as UNKNOWN — which `GRPC_TO_HTTP` has no entry for, so the
    // gateway answers 500 where it should answer 401. `contract.e2e-spec.ts`
    // bounds that class of handler, and this one does not need to join them.
    if (!request.organizationId) return { inboundToken: undefined };

    const organization = await this.prisma
      .scoped(systemContext(request.organizationId))
      .organization.findFirst({
        where: { id: request.organizationId, deletedAt: null },
        select: { inboundToken: true },
      });

    return { inboundToken: organization?.inboundToken ?? undefined };
  }

  /**
   * Issues the tenant's inbound-mail token, or ROTATES an existing one.
   *
   * **One method for both, because they differ only in whether a row already
   * had a value.** Rotation is one of the three properties that motivated an opaque
   * token over a slug for — *an abused address can be rotated without touching
   * anything else* — and it is the property nothing could exercise until this
   * existed: the column was writable by hand-editing a row and by nothing else,
   * so every tenant was permanently unable to receive mail.
   *
   * **The old address stops routing immediately**, which is the point of a
   * rotation and also its cost: mail already in flight to it is dropped as
   * unroutable. That is the correct trade for an address being abused, and it
   * is why this is a deliberate action rather than something a rename does as a
   * side effect.
   */
  async issueInboundToken(
    context: CallerContext,
  ): Promise<IssueInboundTokenResponse> {
    const existing = await this.load(context);
    const inboundToken = generateInboundToken();

    await this.prisma.scoped(context).organization.update({
      where: { id: existing.id },
      data: { inboundToken },
    });

    this.audit.record(context, {
      action: existing.inboundToken
        ? AuditAction.INBOUND_ADDRESS_ROTATED
        : AuditAction.INBOUND_ADDRESS_ENABLED,
      resourceType: AuditResourceType.ORGANIZATION,
      resourceId: existing.id,
      // **The token itself is not recorded, and neither is the old one.** It is
      // not a secret (customers email it), but an audit log is the wrong place
      // to keep a copy of an address somebody rotated precisely to stop using.
    });

    return { inboundToken };
  }

  /**
   * Switches inbound mail off.
   *
   * Sets NULL rather than deleting anything, which returns the tenant to the
   * state one that never enabled email is already in. Idempotent: revoking
   * twice is not an error, because the caller's intent is satisfied either way.
   */
  async revokeInboundToken(
    context: CallerContext,
  ): Promise<RevokeInboundTokenResponse> {
    const existing = await this.load(context);

    if (existing.inboundToken) {
      await this.prisma.scoped(context).organization.update({
        where: { id: existing.id },
        data: { inboundToken: null },
      });

      this.audit.record(context, {
        action: AuditAction.INBOUND_ADDRESS_DISABLED,
        resourceType: AuditResourceType.ORGANIZATION,
        resourceId: existing.id,
      });
    }

    return {};
  }

  /**
   * The lifecycle gate's lookup, by id and unscoped.
   *
   * Unscoped deliberately: the gateway calls it with the organization id from
   * the JWT it has just verified, so the caller is asking about their OWN
   * tenant by construction. Adding a tenant filter here would be circular — the
   * gate runs to decide whether that tenant may proceed at all.
   *
   * Returns the raw status plus a separate `deleted` flag. Collapsing them
   * would hide an offboarded tenant whose status still reads ACTIVE.
   */
  async getOrganizationStatus(
    request: GetOrganizationStatusRequest,
  ): Promise<OrganizationStatusResponse> {
    const organization = await this.prisma
      .scoped(systemContext(request.organizationId))
      .organization.findUnique({
        where: { id: request.organizationId },
        select: { status: true, deletedAt: true },
      });
    if (!organization) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'Organization not found',
      });
    }

    return {
      status: toProtoOrgStatus(organization.status),
      deleted: organization.deletedAt !== null,
    };
  }

  /**
   * Profile only. Quotas are NOT settable here — a tenant raising its own seat
   * limit is the whole billing model gone, so those live behind `/platform/*`.
   */
  async updateOrganization(
    request: UpdateOrganizationRequest,
    context: CallerContext,
  ): Promise<OrganizationResponse> {
    const existing = await this.load(context);

    const data: Prisma.OrganizationUpdateInput = {};
    if (request.name !== undefined) data.name = request.name.trim();

    if (request.slug !== undefined) {
      const slug = request.slug.trim().toLowerCase();
      if (!SLUG_PATTERN.test(slug)) {
        throw new RpcException({
          code: status.INVALID_ARGUMENT,
          message:
            'Slug may contain only lowercase letters, numbers and single hyphens',
        });
      }
      data.slug = slug;
    }

    // Empty clears it. `domain` is globally unique, so two tenants cannot claim
    // one — hence the conflict handling below rather than a pre-check.
    if (request.domain !== undefined) {
      const domain = request.domain.trim().toLowerCase();
      if (domain && !DOMAIN_PATTERN.test(domain)) {
        throw new RpcException({
          code: status.INVALID_ARGUMENT,
          message: `'${domain}' is not a valid domain`,
        });
      }
      data.domain = domain || null;
    }

    const organization = await this.conflictOnDuplicate(() =>
      this.prisma.scoped(context).organization.update({
        where: { id: existing.id },
        data,
      }),
    );

    this.audit.record(context, {
      action: AuditAction.ORGANIZATION_UPDATED,
      resourceType: AuditResourceType.ORGANIZATION,
      resourceId: organization.id,
      metadata: {
        before: {
          name: existing.name,
          slug: existing.slug,
          domain: existing.domain,
        },
        after: {
          name: organization.name,
          slug: organization.slug,
          domain: organization.domain,
        },
      },
    });

    return toOrganizationResponse(organization);
  }

  async getOrganizationSettings(
    context: CallerContext,
  ): Promise<OrganizationSettingsResponse> {
    const organization = await this.load(context);

    return {
      enforceTwoFactor: organization.enforceTwoFactor,
      allowedEmailDomains: organization.allowedEmailDomains,
      // Only a WRITE can introduce a questionable domain, so a read reports none.
      publicDomainWarnings: [],
      ...toLimitOverrides(organization),
      inboundToken: organization.inboundToken ?? undefined,
    };
  }

  /**
   * The two security-relevant tenant settings.
   *
   * **`enforce_two_factor` does not retroactively enrol anyone.** It changes
   * what the NEXT login demands: a member without a second factor is issued an
   * enrolment challenge (`requiresTwoFactorSetup`) rather than a code prompt.
   * That path has to exist before this toggle is reachable, or turning it on
   * locks out every un-enrolled member including the admin who did it — see
   * `TwoFactorEnrolmentGuard` in the gateway.
   *
   * Every admin is emailed, because a silent 2FA-policy change is
   * indistinguishable from an attacker with an admin session.
   */
  async updateOrganizationSettings(
    request: UpdateOrganizationSettingsRequest,
    context: CallerContext,
  ): Promise<OrganizationSettingsResponse> {
    const existing = await this.load(context);

    const data: Prisma.OrganizationUpdateInput = {};
    if (request.enforceTwoFactor !== undefined) {
      data.enforceTwoFactor = request.enforceTwoFactor;
    }

    // A repeated field arrives as [] whether the caller sent an empty list or
    // omitted it entirely, so an explicit flag is the only way to tell "clear
    // the domains" from "do not touch them".
    if (request.replaceAllowedEmailDomains) {
      data.allowedEmailDomains = await this.provenDomains(
        request.allowedEmailDomains,
        existing.allowedEmailDomains,
        context,
      );
    }

    // **Re-checked here, not only at the gateway.** The DTO refuses a widening
    // value with a field-named 400 before a network hop, which is what that
    // layer is for — but this RPC is reachable without it, and a tenant
    // granting itself a bigger allowance is the one outcome the whole layering
    // rule exists to make impossible. Two layers, one number.
    this.applyLimitOverrides(request, data);

    const organization = await this.prisma.scoped(context).organization.update({
      where: { id: existing.id },
      data,
    });

    this.audit.record(context, {
      action: AuditAction.ORGANIZATION_SETTINGS_UPDATED,
      resourceType: AuditResourceType.ORGANIZATION,
      resourceId: organization.id,
      metadata: auditChanges(data, existing, organization),
    });

    if (organization.enforceTwoFactor !== existing.enforceTwoFactor) {
      await this.alertAdmins(
        organization.id,
        'Two-factor authentication policy changed',
        organization.enforceTwoFactor
          ? 'Two-factor authentication is now REQUIRED for everyone in this workspace. Members without it will be asked to enrol at their next sign-in.'
          : 'Two-factor authentication is no longer required for this workspace. Members who enrolled keep their second factor.',
        context,
      );
    }

    return {
      enforceTwoFactor: organization.enforceTwoFactor,
      allowedEmailDomains: organization.allowedEmailDomains,
      // A public domain is refused now, so a write never warns.
      publicDomainWarnings: [],
      ...toLimitOverrides(organization),
      inboundToken: organization.inboundToken ?? undefined,
    };
  }

  /**
   * Three meters, one of which is this service's to answer.
   *
   * **Seats are auth's. Storage is not, and the GATEWAY fills it in** — it
   * holds ingestion's client, and auth cannot dial ingestion because ingestion
   * dials auth on every presign, so the reverse edge would close a cycle on the
   * identity leaf. So `storage` leaves here `available: false` meaning *"not
   * mine to answer"*, and a client never sees that value: the gateway replaces
   * it with the tenant-scoped read before the response is serialized.
   *
   * The AI meter is genuinely unanswered. The ledger and the Redis counter
   * exist, but "spend against budget" is a different read from either, with no
   * caller yet.
   *
   * Unanswered meters report `available: false` with no number rather than 0 —
   * a zero reads as "you have used nothing", which is a claim we cannot make.
   */
  async getOrganizationUsage(
    context: CallerContext,
  ): Promise<OrganizationUsageResponse> {
    return this.usageOf(await this.load(context));
  }

  /** The meters for one organization: its own usage page, or the platform's. */
  async usageOf(
    organization: Organization & { plan: { name: string } | null },
  ): Promise<OrganizationUsageResponse> {
    const seatsUsed = await this.seatsInUse(
      this.prisma.scoped(systemContext(organization.id)),
      organization.id,
    );

    return {
      // The PLAN, alongside the meters. This is the page a customer opens
      // when they hit a limit, and a limit with no plan beside it is a number
      // they cannot act on: the next question is always "what would I get if I
      // upgraded", and answering it on a different page means a second load at
      // the moment someone is already blocked.
      aiModelTier: toProtoAiModelTier(organization.aiModelTier),
      planName: planLabelFor(organization),
      // Kept on the row by the webhook; absent for a tenant no event has named.
      currentPeriodEnd: organization.currentPeriodEnd
        ? toProtoTimestamp(organization.currentPeriodEnd)
        : undefined,
      seats: {
        available: true,
        used: seatsUsed,
        limit: organization.maxAgentSeats,
      },
      // Overwritten by the gateway with ingestion's numbers. The reason is
      // phrased for the case where that leg fails and this one survives — never
      // "storage is not enabled", which was false the moment ingestion started
      // counting bytes and contradicted every refusal that quoted them.
      storage: {
        available: false,
        unavailableReason: UsageUnavailableReason.READ_FAILED,
      },
      aiTokens: await this.aiAllowanceMeter(organization),
      billingCycleStart: toProtoTimestamp(organization.billingCycleStart),
      cycleResetsAt: toProtoTimestamp(cycleResetsAt(organization)),
    };
  }

  /**
   * The AI allowance this cycle, in micros: what the gate has charged against
   * the budget. Read from the counter every spending service increments, so it
   * is the number the gate refuses on. An unreadable counter is `READ_FAILED`,
   * never 0: a zero would read as "nothing spent".
   */
  private async aiAllowanceMeter(
    organization: Pick<
      Organization,
      'id' | 'billingCycleStart' | 'monthlyAiTokenBudget'
    >,
  ): Promise<OrganizationUsageResponse['aiTokens']> {
    try {
      const spent = await this.redis.get(
        quotaCounterKey(organization.id, organization.billingCycleStart),
      );
      return {
        available: true,
        // An absent key is a genuine zero: a new cycle, or nothing spent yet.
        used: Number(spent ?? 0),
        limit: Number(organization.monthlyAiTokenBudget),
      };
    } catch (error) {
      this.logger.warn(
        `AI allowance counter unreadable for ${organization.id}: ${formatErrorMsg(error)}`,
      );
      return {
        available: false,
        unavailableReason: UsageUnavailableReason.READ_FAILED,
      };
    }
  }

  /**
   * Everything a spending service needs to gate a request
   *
   * `ingestion-service` and `rag-service` both need the tier AND the quota
   * columns, and neither may read `postgres_auth` directly (RDM §1.13). This is
   * the one call that answers both, and callers CACHE it against
   * `billing.entitlements_changed` — so it is a cache fill rather than a
   * per-request read, which is what keeps a third-party-shaped dependency off
   * the hot path of every AI question.
   *
   * Deliberately NOT `getCurrentOrganization`. That returns a tenant's name,
   * slug, allowed email domains and onboarding state, none of which a quota
   * gate reads — and shipping them on every cache fill invites a caller to
   * start depending on a field that has nothing to do with entitlements.
   */
  async getOrganizationEntitlements(
    context: CallerContext,
  ): Promise<OrganizationEntitlementsResponse> {
    const organization = await this.load(context);

    return {
      maxAgentSeats: organization.maxAgentSeats,
      maxStorageBytes: Number(organization.maxStorageBytes),
      monthlyAiTokenBudget: Number(organization.monthlyAiTokenBudget),
      aiModelTier: toProtoAiModelTier(organization.aiModelTier),
      // The quota window, and its EPOCH is inside the Redis counter key — so a
      // caller reading a different value from this one would meter into a key
      // nothing else reads, and the tenant would appear to have spent nothing.
      billingCycleStart: toProtoTimestamp(organization.billingCycleStart),
      status: toProtoOrgStatus(organization.status),
    };
  }

  /**
   * Tenant timezones, in BULK.
   *
   * **Service-to-service, with no actor.** The daily rollup jobs run across
   * every tenant that had activity, not on behalf of a caller, so the ids are a
   * FIELD rather than something read from metadata — the same shape
   * `listPermissionHolders` takes and for the same reason.
   *
   * Answers many at once: one round trip per rollup run rather than one per
   * tenant. A job that made a gRPC call per tenant would spend more time
   * resolving timezones than aggregating.
   *
   * An unknown id is simply absent from the response rather than an error: a
   * tenant deleted between the job reading its own tables and asking here is an
   * ordinary race, and failing the whole run over it would lose every other
   * tenant's rollup.
   */
  async listOrganizationTimezones(
    request: ListOrganizationTimezonesRequest,
  ): Promise<ListOrganizationTimezonesResponse> {
    const ids = [...new Set((request.organizationIds ?? []).filter(Boolean))];
    // An empty ask is a valid question with an empty answer, not an error: a
    // run over a quiet window has no tenants to resolve.
    if (ids.length === 0) return { items: [] };

    const organizations = await this.prisma
      .unscoped('cross-tenant job')
      .organization.findMany({
        where: { id: { in: ids }, deletedAt: null },
        select: { id: true, timezone: true },
      });

    return {
      items: organizations.map((organization) => ({
        organizationId: organization.id,
        // `?? undefined`, not `?? 'UTC'`: the DEFAULT belongs to the consumer,
        // which already has to handle an id that came back missing entirely.
        // Defaulting in two places is how they eventually disagree.
        timezone: organization.timezone ?? undefined,
      })),
    };
  }

  /**
   * Every tenant's BILLING CYCLE START, in bulk.
   *
   * **The read that makes per-tenant quota reconciliation possible.** The cycle
   * start differs per tenant, so a sweep that assumed one would reconcile
   * everybody against whichever tenant's cycle it happened to pick — and since
   * `QuotaCounterService` keys on `quota:{org}:{cycleStartEpoch}`, the
   * correction would land under a key the gate never reads while leaving the
   * real one untouched. Reconciliation that reports success and fixes nothing.
   *
   * Same shape and same reasoning as `listOrganizationTimezones`: no actor,
   * ids as a field, unknown ids simply absent.
   */
  async listOrganizationCycles(
    request: ListOrganizationCyclesRequest,
  ): Promise<ListOrganizationCyclesResponse> {
    const ids = [...new Set((request.organizationIds ?? []).filter(Boolean))];
    if (ids.length === 0) return { items: [] };

    const organizations = await this.prisma
      .unscoped('cross-tenant job')
      .organization.findMany({
        where: { id: { in: ids }, deletedAt: null },
        select: { id: true, billingCycleStart: true },
      });

    return {
      items: organizations.map((organization) => ({
        organizationId: organization.id,
        // Absent rather than defaulted, deliberately — see the proto note. A
        // caller that silently substituted the epoch would reconcile against
        // "spend since 1970", which sums every cycle the tenant has ever had.
        billingCycleStart: organization.billingCycleStart
          ? toProtoTimestamp(organization.billingCycleStart)
          : undefined,
      })),
    };
  }

  /**
   * Derived LIVE from the data, never stored.
   *
   * A stored checklist drifts from reality the moment someone deletes the
   * department they just created, and then shows a tick beside something that
   * is no longer true.
   */
  async getOnboarding(context: CallerContext): Promise<OnboardingResponse> {
    const organization = await this.load(context);
    const steps = await this.onboardingSteps(organization.id);

    return {
      steps,
      // Only from PENDING_ONBOARDING, and only once every step is done.
      // `String(...)` because `organizations.status` is a plain VarChar while
      // OrgStatus is a TS enum — the enum's VALUE is deliberately the column's
      // contents, but comparing them directly is an unsafe-enum comparison.
      canComplete:
        organization.status === String(OrgStatus.PENDING_ONBOARDING) &&
        steps.every((step) => step.complete),
      status: toProtoOrgStatus(organization.status),
    };
  }

  /** The setup checklist, each step read from the data as it is now. */
  private async onboardingSteps(organizationId: string) {
    const [departmentCount, memberCount, verifiedAdminCount] =
      await Promise.all([
        this.prisma.scoped(systemContext(organizationId)).department.count({
          where: { deletedAt: null },
        }),
        this.prisma.scoped(systemContext(organizationId)).user.count({
          where: { deletedAt: null },
        }),
        this.prisma.scoped(systemContext(organizationId)).user.count({
          where: {
            deletedAt: null,
            isEmailVerified: true,
          },
        }),
      ]);

    return [
      {
        key: 'verify_email',
        label: 'Verify an administrator email address',
        complete: verifiedAdminCount > 0,
      },
      {
        key: 'create_department',
        label: 'Create your first department',
        complete: departmentCount > 0,
      },
      {
        key: 'invite_team',
        label: 'Invite a colleague',
        complete: memberCount > 1,
      },
    ];
  }

  /**
   * PENDING_ONBOARDING -> ACTIVE, and nothing else, once every setup step is
   * done (FAILED_PRECONDITION naming the open ones otherwise).
   *
   * **409 from any other status.** This must not un-freeze a FROZEN tenant or
   * revive a SUSPENDED_PAST_DUE one — those transitions are the platform's to
   * make, and letting a tenant admin reach them through the onboarding button
   * would make suspension advisory.
   */
  async completeOnboarding(
    _request: CompleteOnboardingRequest,
    context: CallerContext,
  ): Promise<OrganizationResponse> {
    const existing = await this.load(context);

    if (existing.status !== String(OrgStatus.PENDING_ONBOARDING)) {
      throw new RpcException({
        code: status.ABORTED,
        message: `This workspace is ${existing.status}, not pending onboarding`,
      });
    }

    // The checklist decides, not the client: `canComplete` only says so.
    const open = (await this.onboardingSteps(existing.id)).filter(
      (step) => !step.complete,
    );
    if (open.length > 0) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: `Finish every setup step first: ${open
          .map((step) => step.label)
          .join(', ')}`,
      });
    }

    const organization = await this.prisma.scoped(context).organization.update({
      where: { id: existing.id },
      data: { status: OrgStatus.ACTIVE, statusSource: OrgStatusSource.TENANT },
    });
    this.statusPublisher.publish(organization);

    this.audit.record(context, {
      action: AuditAction.ORGANIZATION_ONBOARDING_COMPLETED,
      resourceType: AuditResourceType.ORGANIZATION,
      resourceId: organization.id,
      metadata: { from: existing.status, to: organization.status },
    });

    return toOrganizationResponse(organization);
  }

  /**
   * Requests offboarding: soft-deletes the tenant and cuts off access now.
   *
   * Child rows are deliberately NOT soft-deleted with it. That would be a large
   * write for no gain — the tenant filter already excludes rows whose organization
   * is gone, and login checks organization status — whereas cascading marks
   * would have to be undone one by one if the tenant changes its mind.
   *
   * Sessions ARE revoked, because access must stop at the moment of the
   * request rather than whenever each access token happens to expire.
   *
   * A Super Admin still has to finalise it: self-service tenant deletion with
   * no cooling-off is a support incident waiting to happen, so this records the
   * intent and stops access, and the platform does the irreversible part.
   */
  async deleteOrganization(
    request: DeleteOrganizationRequest,
    context: CallerContext,
  ): Promise<DeleteOrganizationResponse> {
    const existing = await this.load(context);

    const members = await this.prisma.scoped(context).user.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });

    const frozen = await this.prisma.scoped(context).organization.update({
      where: { id: existing.id },
      // FROZEN rather than a `deleted_at` stamp: the row must stay resolvable
      // for the platform to finalise or reverse, and FROZEN is the status the
      // rest of the system already reads as "no access".
      data: { status: OrgStatus.FROZEN, statusSource: OrgStatusSource.TENANT },
    });
    this.statusPublisher.publish(frozen);

    let revokedSessionCount = 0;
    for (const member of members) {
      revokedSessionCount += await this.sessionsService.revokeAllForUser(
        member.id,
      );
    }

    this.audit.record(context, {
      action: AuditAction.ORGANIZATION_OFFBOARD_REQUESTED,
      resourceType: AuditResourceType.ORGANIZATION,
      resourceId: existing.id,
      metadata: {
        reason: request.reason,
        memberCount: members.length,
        revokedSessionCount,
      },
    });

    return { revokedSessionCount };
  }

  /**
   * Seats used: active members PLUS pending invitations.
   *
   * THE definition, owned here because a seat is an organization-level quota.
   * It previously existed twice — in InvitationsService and UsersService —
   * which is how an invite gets rejected by a counter the usage page says has
   * room.
   *
   * Pending invitations reserve a seat: counting only active users would let an
   * admin send 50 invites against 10 seats and blow the quota the moment they
   * were accepted. Expiry releases the reservation.
   *
   * Takes a client rather than using `this.prisma`, so a caller inside a
   * transaction counts through the same connection — otherwise the seat check
   * and the insert it guards see different snapshots.
   */
  async seatsInUse(
    anyClient: AnyTransaction | ScopedClient,
    organizationId: string,
  ): Promise<number> {
    const client = anyClient as Prisma.TransactionClient;
    const [active, pending] = await Promise.all([
      client.user.count({ where: { organizationId, deletedAt: null } }),
      client.userInvitation.count({
        where: {
          organizationId,
          status: InvitationStatus.PENDING,
          expiresAt: { gt: new Date() },
        },
      }),
    ]);

    return active + pending;
  }

  /**
   * Evaluate the seat alarm for one tenant.
   *
   * Lives beside `seatsInUse` because it is the same count read a second time,
   * and a copy of it in each enforcement point would be a second definition of
   * "seats used" that can drift from the one the refusal applies.
   *
   * Called AFTER the row that consumed the seat is committed, so the reading
   * includes it — the crossing is what the tenant needs told.
   *
   * **Not called on invitation acceptance**, which is the tempting fourth call
   * site: `seatsInUse` counts live users plus PENDING invitations, so accepting
   * one moves a row from the second term to the first and the sum does not
   * change. Acceptance can never produce a crossing that creation did not.
   *
   * **May reject** — it queries before reaching `evaluate`'s internal guard —
   * so every caller catches rather than bare-`void`ing it.
   */
  async alertOnSeats(
    organizationId: string,
    maxAgentSeats: number,
  ): Promise<void> {
    const seatsInUse = await this.seatsInUse(
      this.prisma.scoped(systemContext(organizationId)),
      organizationId,
    );

    await this.limitAlerts.evaluate(
      organizationId,
      'seats',
      seatsInUse,
      maxAgentSeats,
    );
  }

  /**
   * The three tenant ceilings, validated and written.
   *
   * **Every layer narrows and no layer widens.** A value above the platform
   * constant is REFUSED rather than clamped: a clamp accepts a request whose
   * intent it did not honour, and the caller has no way to learn its 50 MB
   * became 25. The refusal names the field.
   *
   * Absence and an explicit clear are different instructions, which is why each
   * field carries a flag beside it — see the request message.
   *
   * @throws RpcException `INVALID_ARGUMENT` when a value exceeds its platform
   * ceiling.
   */
  private applyLimitOverrides(
    request: UpdateOrganizationSettingsRequest,
    data: Prisma.OrganizationUpdateInput,
  ): void {
    const rules = [
      {
        field: 'maxDocumentBytesOverride',
        ceiling: BigInt(MAX_DOCUMENT_BYTES),
        value: request.maxDocumentBytesOverride,
        clear: request.clearMaxDocumentBytesOverride,
        asBigInt: true,
      },
      {
        field: 'maxAttachmentBytesOverride',
        ceiling: BigInt(MAX_ATTACHMENT_BYTES),
        value: request.maxAttachmentBytesOverride,
        clear: request.clearMaxAttachmentBytesOverride,
        asBigInt: true,
      },
      {
        field: 'maxAttachmentsPerMessageOverride',
        ceiling: BigInt(MAX_ATTACHMENTS_PER_MESSAGE),
        value: request.maxAttachmentsPerMessageOverride,
        clear: request.clearMaxAttachmentsPerMessageOverride,
        asBigInt: false,
      },
    ] as const;

    for (const rule of rules) {
      if (rule.clear) {
        // NULL, never 0. Zero is a limit that refuses everything; NULL is the
        // absence of a tenant opinion, and the layer above applies.
        (data as Record<string, unknown>)[rule.field] = null;
        continue;
      }

      if (rule.value === undefined) continue;

      const value = BigInt(rule.value);
      if (value < 1n || value > rule.ceiling) {
        throw new RpcException({
          code: status.INVALID_ARGUMENT,
          message: `${rule.field} must be between 1 and ${rule.ceiling}`,
        });
      }

      (data as Record<string, unknown>)[rule.field] = rule.asBigInt
        ? value
        : Number(value);
    }
  }

  /**
   * The allowlist the caller asked for, each domain it adds proved.
   *
   * The allowlist decides who joins this tenant at sign-up, so a domain joins
   * it only once the tenant shows it owns it: **the acting admin's own address
   * is on that domain, and verified.** A verified address proves mail there
   * reaches this admin. A public domain (`PUBLIC_EMAIL_DOMAINS`) is refused
   * whoever asks, because an address there proves nothing about the domain.
   *
   * Only an ADDED domain is checked: one already on the list stays, so a second
   * admin can remove one domain without proving the rest.
   *
   * @example await this.provenDomains(['acme.com'], [], context) // ['acme.com'] for a verified admin@acme.com
   */
  private async provenDomains(
    requested: string[],
    existing: string[],
    context: CallerContext,
  ): Promise<string[]> {
    const domains = [
      ...new Set(requested.map((domain) => domain.trim().toLowerCase())),
    ].filter(Boolean);
    const added = domains.filter((domain) => !existing.includes(domain));

    for (const domain of added) {
      if (!DOMAIN_PATTERN.test(domain)) {
        throw new RpcException({
          code: status.INVALID_ARGUMENT,
          message: `'${domain}' is not a valid domain`,
        });
      }
      if (PUBLIC_EMAIL_DOMAINS.has(domain)) {
        throw new RpcException({
          code: status.INVALID_ARGUMENT,
          message: `${domain} is a public email domain, so it can't be allowed: anyone can get an address there.`,
        });
      }
    }
    if (added.length === 0) return domains;

    const actor = await this.prisma.scoped(context).user.findFirst({
      where: { id: requireActor(context), deletedAt: null },
      select: { email: true, isEmailVerified: true },
    });
    const proved =
      actor?.isEmailVerified === true ? extractEmailDomain(actor.email) : null;
    for (const domain of added) {
      if (domain !== proved) {
        throw new RpcException({
          code: status.INVALID_ARGUMENT,
          message: `You can allow ${domain} only once your own address at ${domain} is verified.`,
        });
      }
    }

    return domains;
  }

  /** Everyone who could have made this change should hear that it happened. */
  private async alertAdmins(
    organizationId: string,
    headline: string,
    detail: string,
    context: CallerContext,
  ): Promise<void> {
    const admins = await this.prisma.scoped(context).user.findMany({
      where: {
        deletedAt: null,
        roles: {
          some: { permissions: { some: { code: 'organization.update' } } },
        },
      },
      select: { email: true, fullName: true },
    });

    for (const admin of admins) {
      this.notifications.sendEmail({
        template: EmailTemplateName.SECURITY_ALERT,
        to: admin.email,
        data: {
          fullName: admin.fullName,
          headline,
          detail,
          origin: { ip: context.ip, userAgent: context.userAgent },
        },
      });
    }
  }

  /** Always the caller's own tenant, resolved from the verified context. */
  private async load(
    context: CallerContext,
  ): Promise<Organization & { plan: { name: string } | null }> {
    const organizationId = requireTenant(context);

    const organization = await this.prisma
      .scoped(context)
      .organization.findFirst({
        where: { id: organizationId, deletedAt: null },
        // The plan's name rides along for `planLabelFor`. One join, and it
        // replaces a reverse-lookup by tier that could not tell two plans on the
        // same tier apart.
        include: { plan: { select: { name: true } } },
      });
    if (!organization) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'Organization not found',
      });
    }

    return organization;
  }

  private async conflictOnDuplicate<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      throw organizationConflict(error) ?? error;
    }
  }
}

/**
 * A display label derived from the TIER, never stored.
 *
 * Storing a plan name would be the mirroring RDM §1.15 refuses: it diverges the
 * first time someone renames a product in the Stripe dashboard, silently,
 * because both sides keep answering confidently. Deriving it is approximate —
 * two plans can share a tier — and that is fine for a LABEL. It would not be
 * fine for anything that made a decision, and nothing does.
 */
function planLabelFor(organization: {
  aiModelTier: string;
  stripeSubscriptionId: string | null;
  plan?: { name: string } | null;
}): string {
  if (!organization.stripeSubscriptionId) return 'Free';

  // The plan's OWN name, not a guess from the tier. The code catalogue had to
  // reverse the label out of `aiModelTier`, which collapsed every QUALITY plan
  // into whichever one it found first — so two tenants on different plans could
  // read the same label. The row knows.
  return organization.plan?.name ?? organization.aiModelTier;
}

/**
 * When the AI allowance next resets: the invoice period's end, kept by the
 * webhook, or, for a tenant with no period, a calendar month after the cycle
 * start (in UTC, as the cycle start is written).
 *
 * @example cycleResetsAt({ currentPeriodEnd: null, billingCycleStart: new Date('2026-10-05T00:00:00Z') }) // 2026-11-05T00:00:00Z
 */
export function cycleResetsAt(organization: {
  currentPeriodEnd: Date | null;
  billingCycleStart: Date;
}): Date {
  if (organization.currentPeriodEnd) return organization.currentPeriodEnd;
  const next = new Date(organization.billingCycleStart);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return next;
}

/**
 * The tenant's own ceilings, as the settings screen reads them back.
 *
 * `undefined` for a NULL column — absent means "configured nothing", and a zero
 * would read as a limit that refuses everything.
 */
function toLimitOverrides(organization: {
  maxDocumentBytesOverride: bigint | null;
  maxAttachmentBytesOverride: bigint | null;
  maxAttachmentsPerMessageOverride: number | null;
}) {
  return {
    maxDocumentBytesOverride:
      organization.maxDocumentBytesOverride === null
        ? undefined
        : Number(organization.maxDocumentBytesOverride),
    maxAttachmentBytesOverride:
      organization.maxAttachmentBytesOverride === null
        ? undefined
        : Number(organization.maxAttachmentBytesOverride),
    maxAttachmentsPerMessageOverride:
      organization.maxAttachmentsPerMessageOverride ?? undefined,
  };
}
