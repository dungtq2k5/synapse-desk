/**
 * Every cache scope in the gateway, named once
 *
 * **A scope is written in two places by nature**: at the read that caches it
 * and at the write that evicts it. Two string literals is how a mutation ends
 * up invalidating `department` while the read caches `departments`, which is
 * not a failure anything reports — the read simply never sees an eviction and
 * serves its TTL out, forever, correctly by its own lights.
 */
export const CACHE_SCOPES = {
  permissions: 'permissions',
  /**
   * The catalogue as GRAPHQL stores it — deliberately not `permissions`.
   *
   * The two surfaces cache different SHAPES of the same data. `CacheableInterceptor`
   * runs outside `TransformInterceptor`, so `GET /permissions` stores the whole
   * response envelope — `{ success, statusCode, message, warning, data }` — while
   * a resolver stores the bare list. Sharing one key means whichever surface
   * writes first decides the shape and the other misreads it: GraphQL hands an
   * envelope to a list field, or REST returns a bare array where a client
   * expects the envelope.
   *
   * A second entry per tenant is the price, and it is the right one — the
   * alternative couples a loader to the response envelope's layout.
   *
   * **TTL-only, like its twin.** Nothing invalidates `permissions` either: the
   * catalogue is a function of the deploy as much as the tenant, and the route
   * accepts up to an hour of editors offering a just-retired code because the
   * API refuses the grant regardless. This scope inherits that, so the two age
   * out together rather than one going stale against the other.
   */
  permissionsGraphql: 'permissions-graphql',
  roles: 'roles',
  departments: 'departments',
  organizations: 'organizations',
  documents: 'documents',
  tickets: 'tickets',
  users: 'users',
  /** The AI settings and tier. */
  settings: 'settings',
  /** Every analytics endpoint, nested as `analytics:{endpoint}`. */
  analytics: 'analytics',
  /** One cached entity, nested as `entity:{kind}:{id}` — see {@link entityScope}. */
  entity: 'entity',
} as const;

export type CacheScope = (typeof CACHE_SCOPES)[keyof typeof CACHE_SCOPES];

/** A scope, or one nested under it with `:` (`analytics:overview`). */
export type CacheScopeKey = CacheScope | `${CacheScope}:${string}`;

/**
 * The entities that get a cache scope of their own.
 *
 * Named because two places take it — {@link entityScope} and
 * `entityFromParam` — and a second inline `'user' | 'department'` is one that
 * stops matching the moment a third entity is added.
 */
export type EntityScopeKind = 'user' | 'department';

/**
 * The scope for ONE cached entity.
 *
 * `entity:user:abc` rather than a `entity:user` scope with an `id` parameter,
 * and the difference is what makes eviction work at two granularities with one
 * mechanism:
 *
 *   - `invalidateScope(org, entityScope('user', id))` drops exactly that user,
 *     because the pattern is `…|entity:user:abc[|:]*`.
 *   - `invalidateScope(org, 'entity:user')` drops every cached user in the
 *     tenant, because `entity:user` is followed by `:` — which the same
 *     character class matches.
 *
 * The precise form is the one a mutation uses. The coarse one is there for the
 * day something changes users in bulk.
 */
export const entityScope = (kind: EntityScopeKind, id: string): CacheScopeKey =>
  `${CACHE_SCOPES.entity}:${kind}:${id}`;

/**
 * How long a cached entity lives.
 *
 * **The TTL is the backstop, not the mechanism.** Every writer of a
 * `UserSummary`'s fields is a gateway mutation (`updateOwnProfile`,
 * `updateUser`, `confirmAvatarUpload`, `deleteAvatar`), and `PATCH
 * /departments/:id` is the only writer of a department — so `@InvalidateCache`
 * is precise invalidation here rather than a fallback, and this bound exists
 * for the writer nobody has enumerated yet.
 *
 * Five minutes rather than an hour for that reason: the shorter the backstop,
 * the smaller the damage from the origin we have not thought of.
 */
export const ENTITY_TTL_SECONDS = 5 * 60;

/**
 * How long the permission catalogue is cached: `GET /permissions` and the
 * GraphQL loader keep separate entries under separate scopes, and share this
 * one hour so REST and GraphQL agree about how stale the catalogue is.
 *
 * The hour's cost is inherited with it — a deploy that retires a permission code
 * leaves up to an hour of editors offering it, and the API refuses the grant
 * regardless.
 */
export const PERMISSION_CATALOGUE_TTL_SECONDS = 60 * 60;
