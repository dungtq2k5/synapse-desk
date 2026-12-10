import { asMember } from '../vocabulary';

/**
 * @file The tenant lifecycle: what each `organizations.status` permits, and which
 * transitions between them are legal.
 *
 * Both tables are POLICY rather than data, which is why they live beside the
 * enum instead of in whichever service happened to need them first.
 */

/**
 * Why a usage meter has no number (`unavailableReason`).
 *
 * - `READ_FAILED`: it couldn't be read just now; trying again may work.
 * - `NOT_AVAILABLE`: this organization has no such meter.
 */
export enum UsageUnavailableReason {
  READ_FAILED = 'READ_FAILED',
  NOT_AVAILABLE = 'NOT_AVAILABLE',
}

export enum OrgStatus {
  PENDING_ONBOARDING = 'PENDING_ONBOARDING',
  ACTIVE = 'ACTIVE',
  SUSPENDED_PAST_DUE = 'SUSPENDED_PAST_DUE',
  FROZEN = 'FROZEN',
}

/**
 * Whether a value read back from storage (a cache entry, a JSON column) is a
 * status this build knows.
 *
 * @example isOrgStatus('ACTIVE') // true
 */
export function isOrgStatus(value: unknown): value is OrgStatus {
  return (Object.values(OrgStatus) as unknown[]).includes(value);
}

/** Organizations counted by status, keyed only by statuses this build knows. */
export type OrgStatusCounts = Partial<Record<OrgStatus, number>>;

/**
 * Counts off the wire keyed by status, or an error naming a status this build
 * doesn't know.
 *
 * @example toOrgStatusCounts({ ACTIVE: 3 }) // { ACTIVE: 3 }
 */
export function toOrgStatusCounts(
  counts: Record<string, number>,
): OrgStatusCounts {
  for (const status of Object.keys(counts)) {
    asMember(Object.values(OrgStatus), status, 'organization status');
  }

  return counts;
}

/**
 * Who set an organization's current status: a Super Admin, the tenant itself
 * (finishing onboarding, deleting its workspace) or billing (a Stripe
 * subscription event). Stored beside the status as `status_source`; NULL on a
 * row whose status predates the column.
 *
 * Billing lifts only a restriction billing set (auth-service's entitlement
 * writer); a restriction of unknown source is not billing's.
 */
export enum OrgStatusSource {
  PLATFORM = 'PLATFORM',
  TENANT = 'TENANT',
  BILLING = 'BILLING',
}

/** The statuses that take access away, as opposed to the ones that grant it. */
export const RESTRICTING_ORG_STATUSES: readonly OrgStatus[] = [
  OrgStatus.SUSPENDED_PAST_DUE,
  OrgStatus.FROZEN,
];

/**
 * What a tenant may do in each lifecycle state (api-endpoints-plan).
 *
 * The table is the whole policy, declared once so the gateway gate and any
 * future consumer read the same rules rather than each encoding their own idea
 * of what SUSPENDED_PAST_DUE permits.
 *
 *   PENDING_ONBOARDING  auth + the onboarding flow only
 *   ACTIVE              everything
 *   SUSPENDED_PAST_DUE  reads only, plus auth and billing — a past-due tenant
 *                       must still be able to see its data and pay, or
 *                       suspension becomes indistinguishable from deletion
 *   FROZEN              auth only; every business route refused
 */
export enum OrgAccess {
  /** Signing in, refreshing, logging out, password reset. Never blocked — a
   * user of a frozen tenant must still be able to authenticate and be told
   * why they cannot proceed. */
  AUTH = 'AUTH',
  /** Reading business data. */
  READ = 'READ',
  /** Changing business data. */
  WRITE = 'WRITE',
  /** The onboarding flow itself, which by definition runs before ACTIVE. */
  ONBOARDING = 'ONBOARDING',
  /** Billing and the usage pages a past-due tenant needs to settle up. */
  BILLING = 'BILLING',
}

export const ORG_STATUS_ACCESS: Record<OrgStatus, readonly OrgAccess[]> = {
  [OrgStatus.PENDING_ONBOARDING]: [
    OrgAccess.AUTH,
    OrgAccess.ONBOARDING,
    // Reads and writes are permitted while onboarding: the checklist asks the
    // admin to create a department and invite a colleague, which they cannot do
    // from a read-only tenant. Onboarding is a state of NOT-YET-BILLED, not of
    // restricted trust.
    OrgAccess.READ,
    OrgAccess.WRITE,
    OrgAccess.BILLING,
  ],
  [OrgStatus.ACTIVE]: [
    OrgAccess.AUTH,
    OrgAccess.READ,
    OrgAccess.WRITE,
    OrgAccess.ONBOARDING,
    OrgAccess.BILLING,
  ],
  [OrgStatus.SUSPENDED_PAST_DUE]: [
    OrgAccess.AUTH,
    OrgAccess.READ,
    OrgAccess.BILLING,
  ],
  [OrgStatus.FROZEN]: [OrgAccess.AUTH],
};

/**
 * Legal `organizations.status` transitions (see the remaining-work doc).
 *
 * An explicit allowlist rather than "anything goes with a reason": the illegal
 * ones matter. FROZEN -> SUSPENDED_PAST_DUE would silently restore read access
 * to a tenant frozen for abuse, and PENDING_ONBOARDING is unreachable once
 * left — a tenant cannot un-onboard.
 */
export const ORG_STATUS_TRANSITIONS: Record<OrgStatus, readonly OrgStatus[]> = {
  [OrgStatus.PENDING_ONBOARDING]: [OrgStatus.ACTIVE, OrgStatus.FROZEN],
  [OrgStatus.ACTIVE]: [OrgStatus.SUSPENDED_PAST_DUE, OrgStatus.FROZEN],
  [OrgStatus.SUSPENDED_PAST_DUE]: [OrgStatus.ACTIVE, OrgStatus.FROZEN],
  [OrgStatus.FROZEN]: [OrgStatus.ACTIVE],
};

/**
 * The shape a slug must have: lowercase alphanumeric words joined by single
 * hyphens, with no hyphen at either end (`northwind-health`, not `-a`, `a-` or
 * `a--b`).
 *
 * **A cross-service CONTRACT, which is why it lives here.** auth-service's
 * `generateUniqueOrganizationSlug` PRODUCES slugs at registration (no DTO in
 * that path), and the gateway's DTOs VALIDATE slugs on every later edit — a
 * value the producer can emit and the validator rejects is an organization
 * that cannot be edited without changing a field its admin never chose, and
 * the symptom appears on a `PATCH` months after the registration that caused
 * it. Producer conformance is pinned in auth's own `utils.spec.ts`, against
 * this constant.
 *
 * **A format rule, not a character exclusion.** Before it, a slug had only a
 * length bound, so a space, a `/`, an `@` or an emoji all passed — in a field
 * that is `@unique` and reads like a URL segment.
 *
 * The generator lowercases the domain and joins its alphanumeric runs with
 * single hyphens, so a punycode label (`xn--…`) cannot emit a doubled one.
 * A slug already stored before this rule is not migrated: an edit that leaves
 * the slug out of the request still succeeds.
 */
export const ORGANIZATION_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * The shape a domain must have: ASCII hostname labels, at least one dot.
 *
 * **A format rule, so emoji fall out as a side effect rather than as the
 * target.** An emoji rule alone would be the same category error as putting one
 * on `slug`: it refuses one bad class and leaves spaces, `@`, `/` and `..`
 * accepted in a field compared against the domain half of an email address.
 *
 * The gateway's DTOs validate it, and auth-service checks it again on the
 * writes no DTO reaches (it normalizes with `.trim().toLowerCase()` first), so
 * `🎉.COM ` can't be tidied and stored.
 *
 * **ASCII only, which means punycode.** `münchen.de` is refused rather than
 * accepted-and-mangled: nothing in the stack punycodes, so accepting the
 * Unicode form would let one domain be stored two ways and match neither
 * reliably. IDN needs the conversion to happen BEFORE the comparison, not a
 * wider pattern here.
 */
export const ORGANIZATION_DOMAIN_PATTERN =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
