/**
 * @file Limits of a request that both the gateway and a client hold: the
 * gateway refuses past them, and a client says so before it sends.
 *
 * One only the gateway checks stays in its `common/config/dto.config.ts`.
 */

export const MIN_FULL_NAME_LENGTH = 2;

export const MAX_FULL_NAME_LENGTH = 150;

export const MIN_DEPARTMENT_NAME_LENGTH = 2;

/** Matches `departments.name` — `@db.VarChar(100)`. A longer value would pass
 * validation and then fail as a Postgres error, which reads as a 500. */
export const MAX_DEPARTMENT_NAME_LENGTH = 100;

/** `departments.description` is `@db.Text`; this bounds the REQUEST. */
export const MAX_DEPARTMENT_DESCRIPTION_LENGTH = 2000;

export const MIN_ROLE_NAME_LENGTH = 2;

/** Matches `roles.name` — `@db.VarChar(100)`. */
export const MAX_ROLE_NAME_LENGTH = 100;

/** `roles.description` is `@db.Text`; this bounds the REQUEST, not the column. */
export const MAX_ROLE_DESCRIPTION_LENGTH = 2000;

/**
 * Users per bulk role assignment.
 *
 * **The bound and the transaction budget are one decision**, so the arithmetic
 * lives here. The service applies the change through `setUserRoles` PER USER,
 * inside a single interactive transaction: a role load, a current-set read, a
 * `user.update`, up to two counter updates, and a `user.count` when `ORG_ADMIN`
 * is leaving — five to six serialized round trips each.
 *
 * ```
 *  | Users | Round trips | @2ms (local) | @10ms (managed Postgres) |
 *  | :---- | :---- | :---- | :---- |
 *  | 100 | 500–600 | ~1.1 s | **5–6 s** |
 *  | 50 | 250–300 | ~0.6 s | ~3 s |
 * ```
 *
 * Prisma's default interactive-transaction timeout is **5 seconds**, so 100 is
 * at or over it the moment the database is a network hop away — which is
 * exactly the shape that passes in testing and fails on the one tenant with 100
 * people to add. 50 halves the worst case and is still 2.5× the plan's
 * motivating "add 20 people to this role".
 *
 * The service also passes an explicit `timeout`; this cap is the other half of
 * that pair, not a substitute for it.
 */
export const MAX_ROLE_ASSIGNMENT_USERS = 50;

/** Roles one person may be given in one change. */
export const MAX_ROLES_PER_USER = 50;

export const MIN_ORGANIZATION_NAME_LENGTH = 2;

/** Matches `organizations.name` — `@db.VarChar(255)`. */
export const MAX_ORGANIZATION_NAME_LENGTH = 255;

export const MIN_ORGANIZATION_SLUG_LENGTH = 2;

/** Matches `organizations.slug` — `@db.VarChar(100)`, and `@unique`. */
export const MAX_ORGANIZATION_SLUG_LENGTH = 100;

/** Matches `organizations.allowed_email_domains` — `@db.VarChar(255)`. */
export const MAX_ORGANIZATION_DOMAIN_LENGTH = 255;

/**
 * The free-text reason a privileged action carries into `audit_logs`.
 *
 * Shared by every "why did you do that" field — suspend, reset billing cycle,
 * offboard, delete. One bound because they are one kind of thing: the answer to
 * "why is Acme frozen?", read six months later by somebody else.
 */
export const MAX_ADMIN_REASON_LENGTH = 500;

/** Longest reason accepted when locking an account. */
export const MAX_LOCK_REASON_LENGTH = 500;

/** TOTP is six digits — RFC 6238's default, and what the authenticator shows. */
export const TOTP_CODE_LENGTH = 6;

/** Longest instruction accepted when steering an AI draft. */
export const MAX_DRAFT_INSTRUCTION_LENGTH = 500;

/** One knowledge query. A 50,000-character "query" is one embedding call charged to the tenant. */
export const MAX_KNOWLEDGE_QUERY_LENGTH = 1_000;

/**
 * Stripe's own vocabulary, not ours.
 *
 * Kept as strings rather than an enum for the reason the column is a `VarChar`:
 * a new interval Stripe supports must not need a proto change to express.
 */
export const PLAN_BILLING_INTERVALS = ['month', 'year'] as const;
export type PlanBillingInterval = (typeof PLAN_BILLING_INTERVALS)[number];

/** Billing variants of ONE plan. Two is the real case; the cap is a sanity bound. */
export const MAX_PLAN_PRICES = 12;

/** Page size for the cursor-paginated notification feed, clamped again by notification-service. */
export const NOTIFICATION_FEED_LIMIT = {
  DEFAULT: 20,
  MAX: 100,
} as const;

/**
 * How long a rotated-out secret keeps verifying.
 *
 * Rotation without an overlap is an outage the customer schedules: the moment
 * the secret changes, every in-flight and queued delivery signs with a key the
 * receiver no longer has. Both signatures are sent during the window.
 */
export const WEBHOOK_ROTATION_OVERLAP_HOURS = 24;

/** The URL column's width (`VarChar(2000)`) and the DTO's bound, one number. */
export const MAX_WEBHOOK_URL_LENGTH = 2_000;

/** The description's bound. Webhook-owned — NOT one of the 500-character audit
 * reasons (`MAX_ADMIN_REASON_LENGTH`, `MAX_LOCK_REASON_LENGTH`), which happen
 * to share the value and mean something else.
 */
export const MAX_WEBHOOK_DESCRIPTION_LENGTH = 500;

/**
 * The deliveries listing's page bound and REST default.
 *
 * `MAX` is enforced on both sides of the wire: the gateway's query DTO and
 * notification-service's own clamp.
 */
export const WEBHOOK_DELIVERY_LIMIT = { DEFAULT: 50, MAX: 100 } as const;
