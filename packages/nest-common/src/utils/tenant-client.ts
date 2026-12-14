import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import type { CallerContext } from '@synapsedesk/contracts';
import { requireTenant } from './tenant-scope';

/**
 * **The tenant-scoped Prisma client**: a query extension that adds the
 * caller's tenant to every query on a tenant-owned model, so a forgotten
 * `organizationId` can't read or write another tenant's rows.
 *
 * Each service's `PrismaService` exposes it as `scoped(context)`, built from
 * that service's rule table (one rule per model, held complete by a test), and
 * keeps the bare client behind `unscoped(reason)` for what crosses tenants by
 * design. Soft delete is not this client's business: call sites keep their
 * `deletedAt: null`.
 */

/** How one model reaches its tenant. */
export type TenantRule =
  /** The model has an `organizationId` column. */
  | { kind: 'tenant' }
  /**
   * `organizationId`, or NULL for a row every tenant shares (auth's system
   * roles). Reads see both; a write names the caller's tenant.
   */
  | { kind: 'tenantOrGlobal' }
  /** The model IS the tenant (`Organization`): its `id` is the tenant. */
  | { kind: 'self' }
  /**
   * A child table with no tenant column: the relation filter that reaches one,
   * e.g. `(org) => ({ ticket: { organizationId: org } })`. Reads and bulk
   * writes are filtered through it; a create is the caller's to check, by
   * loading the parent scoped first.
   */
  | { kind: 'through'; where: (organizationId: string) => object }
  /** Not tenant data: a global catalog, a job heartbeat, a cursor. */
  | { kind: 'none' };

/** One rule per model, keyed by Prisma's model name (`TicketMessage`). */
export type TenantRules = Record<string, TenantRule>;

/**
 * Why a call site may use the bare client. A closed list, so every use is
 * greppable and reviewed; the guard in `packages/repo-guards` holds which files may.
 */
export const UNSCOPED_REASONS = [
  /** A sweep, rollup or retention job that walks every tenant. */
  'cross-tenant job',
  /** A queued job that carries only the id of a row this service wrote. */
  'job by row id',
  /** The platform console: a Super Admin naming any tenant. */
  'platform',
  /** Seeding, schema objects and the readiness check. */
  'schema',
  /** A caller that has no tenant yet: sign-in, sign-up, a token in a link. */
  'before a tenant',
  /**
   * A row keyed by a value unique across every tenant (a device's push
   * token), which moves to whichever tenant presents it.
   */
  'globally unique key',
  /**
   * The caller's own user row and its credentials (OTPs, 2FA, sessions),
   * keyed by an id proven theirs (`requireSelf`, a session, a token).
   */
  'own account',
  /** The plan catalog and the permission list: shared by every tenant. */
  'shared catalog',
] as const;

export type UnscopedReason = (typeof UNSCOPED_REASONS)[number];

const READS_AND_BULK = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
]);

const CREATES = new Set(['create', 'createMany', 'createManyAndReturn']);

type Args = {
  where?: Record<string, unknown>;
  data?: unknown;
  create?: unknown;
};

function filterFor(rule: TenantRule, organizationId: string): object | null {
  switch (rule.kind) {
    case 'tenant':
      return { organizationId };
    case 'tenantOrGlobal':
      return { OR: [{ organizationId }, { organizationId: null }] };
    case 'self':
      return { id: organizationId };
    case 'through':
      return rule.where(organizationId);
    case 'none':
      return null;
  }
}

/**
 * `where` with the tenant filter added under `AND`, which keeps every unique
 * field at the top for `findUnique`/`update`/`delete` and never clobbers an
 * `OR` the caller wrote.
 */
function withFilter(
  where: Record<string, unknown> | undefined,
  filter: object,
): Record<string, unknown> {
  const and: unknown = where?.AND;
  const existing: unknown[] =
    and === undefined ? [] : Array.isArray(and) ? and : [and];

  return { ...where, AND: [...existing, filter] };
}

/** One row's `data` for a create, with the tenant set or checked. */
function stamped(
  model: string,
  data: unknown,
  organizationId: string,
): unknown {
  const row = (data ?? {}) as Record<string, unknown>;
  const named = row.organizationId;

  if (named !== undefined && named !== organizationId) {
    throw new RpcException({
      code: status.INTERNAL,
      message: `A ${model} create names tenant ${JSON.stringify(named)} from a client scoped to ${organizationId}`,
    });
  }

  return { ...row, organizationId };
}

/**
 * The args a query runs with once scoped to `organizationId` under `rule`.
 * Pure, so every operation kind is unit-tested without a database.
 *
 * @example scopedArgs('Ticket', { kind: 'tenant' }, 'findUnique', { where: { id } }, org)
 * // { where: { id, AND: [{ organizationId: org }] } }
 */
export function scopedArgs(
  model: string,
  rule: TenantRule | undefined,
  operation: string,
  args: unknown,
  organizationId: string,
): unknown {
  if (!rule) {
    throw new RpcException({
      code: status.INTERNAL,
      message: `No tenant rule for model ${model}: add it to the service's rule table`,
    });
  }
  const filter = filterFor(rule, organizationId);
  if (!filter) return args;

  const given = (args ?? {}) as Args;

  if (READS_AND_BULK.has(operation)) {
    return { ...given, where: withFilter(given.where, filter) };
  }

  if (CREATES.has(operation) || operation === 'upsert') {
    if (rule.kind === 'self') {
      throw new RpcException({
        code: status.INTERNAL,
        message: `A tenant-scoped client can't create a ${model}: use the platform's unscoped client`,
      });
    }
    if (rule.kind === 'through') {
      // The parent was loaded scoped; the child's filter still guards reads.
      return operation === 'upsert'
        ? { ...given, where: withFilter(given.where, filter) }
        : args;
    }
    if (operation === 'upsert') {
      return {
        ...given,
        where: withFilter(given.where, filter),
        create: stamped(model, given.create, organizationId),
      };
    }

    const data = Array.isArray(given.data)
      ? given.data.map((row) => stamped(model, row, organizationId))
      : stamped(model, given.data, organizationId);

    return { ...given, data };
  }

  // A new Prisma operation is refused until this file knows how to scope it.
  throw new RpcException({
    code: status.INTERNAL,
    message: `The tenant-scoped client doesn't know how to scope ${model}.${operation}`,
  });
}

/** One relation field: the model it reaches, and if it holds a list. */
export type TenantRelation = { model: string; list: boolean };

/**
 * Every model's relation fields, as a service's generated `RELATIONS`
 * writes them: `{ User: { roles: { model: 'Role', list: true } } }`.
 */
export type TenantRelations = Readonly<
  Record<string, Readonly<Record<string, TenantRelation>>>
>;

/**
 * A service's generated schema facts: its `RELATIONS`, and its `AMBIGUOUS`
 * models, those with a column named `data` or `where`.
 */
export type TenantSchema = {
  relations: TenantRelations;
  ambiguous: Readonly<Record<string, readonly string[]>>;
};

/** What the nested walk needs besides the tenant. */
type Scope = TenantSchema & {
  rules: TenantRules;
  organizationId: string;
};

const WRITE_OPERATIONS = new Set([
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'upsert',
]);

/**
 * The args with every NESTED write that reaches a tenant's rows scoped too.
 *
 * The extension sees only the top-level query, so a nested write is walked
 * here, at every depth, through the service's relation map:
 *
 * - a nested `create`, `createMany` or `connectOrCreate`'s `create` on a
 *   tenant model is stamped with the tenant, or refused when it names another;
 * - a nested `connect`, `set`, `disconnect`, `update`, `updateMany`,
 *   `delete`, `deleteMany`, `upsert` or `connectOrCreate`'s `where` gets the
 *   target's tenant filter, so another tenant's id is not found rather than
 *   linked;
 * - a key this walk doesn't know, on a relation, is refused.
 *
 * Pure, like {@link scopedArgs}.
 *
 * @example scopedNested('User', 'update', { where: { id }, data: { roles: { connect: [{ id: roleId }] } } }, scope)
 * // data.roles.connect[0] is { id: roleId, AND: [{ OR: [{ organizationId: org }, { organizationId: null }] }] }
 */
export function scopedNested(
  model: string,
  operation: string,
  args: unknown,
  scope: TenantScope,
): unknown {
  if (!WRITE_OPERATIONS.has(operation) || !isObject(args)) return args;

  if (operation === 'upsert') {
    return {
      ...args,
      create: walkData(model, args.create, scope),
      update: walkData(model, args.update, scope),
    };
  }
  if (!('data' in args)) return args;
  const data = Array.isArray(args.data)
    ? args.data.map((row) => walkData(model, row, scope))
    : walkData(model, args.data, scope);
  return { ...args, data };
}

/** The scope {@link scopedNested} takes. */
export type TenantScope = Scope;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function each<T>(value: unknown, map: (one: unknown) => T): T | T[] {
  return Array.isArray(value) ? value.map(map) : map(value);
}

/** One row's write data, its relation fields scoped. */
function walkData(model: string, data: unknown, scope: Scope): unknown {
  if (!isObject(data)) return data;
  const relations = scope.relations[model] ?? {};

  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => {
      const relation = relations[key];
      return relation && value !== undefined
        ? [key, walkRelation(model, key, relation, value, scope)]
        : [key, value];
    }),
  );
}

/** A relation field's nested operations, each scoped to the target's rule. */
function walkRelation(
  model: string,
  field: string,
  relation: TenantRelation,
  value: unknown,
  scope: Scope,
): unknown {
  const target = relation.model;
  const rule = scope.rules[target];
  if (!rule) {
    throw new RpcException({
      code: status.INTERNAL,
      message: `No tenant rule for model ${target}: add it to the service's rule table`,
    });
  }
  // A shape this walk can't read is refused, never passed on unscoped.
  const object = (one: unknown): Record<string, unknown> => {
    if (isObject(one)) return one;
    throw new RpcException({
      code: status.INTERNAL,
      message: `The tenant-scoped client can't read the nested write on ${model}.${field}`,
    });
  };
  const filter = filterFor(rule, scope.organizationId);
  const where = (one: unknown) =>
    filter ? withFilter(object(one), filter) : object(one);
  const create = (one: unknown) =>
    walkData(target, createRow(target, rule, object(one), scope), scope);

  return Object.fromEntries(
    Object.entries(object(value)).map(([operation, given]) => {
      switch (operation) {
        case 'create':
          return [operation, each(given, create)];
        case 'createMany': {
          // Not an object: no `data`, and its first row is refused below.
          const many = isObject(given) ? given : {};
          return [
            operation,
            {
              ...many,
              data: each(many.data, (one) =>
                createRow(target, rule, object(one), scope),
              ),
            },
          ];
        }
        case 'connectOrCreate':
          return [
            operation,
            each(given, (one) => {
              const item = object(one);
              return {
                ...item,
                where: where(item.where),
                create: create(item.create),
              };
            }),
          ];
        case 'connect':
        case 'set':
        case 'disconnect':
        case 'delete':
        case 'deleteMany':
          // `true` on a to-one relation names the one row already linked.
          return [
            operation,
            typeof given === 'boolean' ? given : each(given, where),
          ];
        case 'update':
        case 'updateMany':
          return [
            operation,
            each(given, (one) =>
              updateOne(
                target,
                relation.list,
                operation,
                object(one),
                filter,
                scope,
              ),
            ),
          ];
        case 'upsert':
          return [
            operation,
            each(given, (one) => {
              const item = object(one);
              return {
                ...item,
                ...(filter && (relation.list || item.where !== undefined)
                  ? {
                      where: withFilter(
                        isObject(item.where) ? item.where : {},
                        filter,
                      ),
                    }
                  : {}),
                create: create(item.create),
                update: walkData(target, item.update, scope),
              };
            }),
          ];
        default:
          throw new RpcException({
            code: status.INTERNAL,
            message: `The tenant-scoped client doesn't know the nested ${operation} on ${model}.${field}`,
          });
      }
    }),
  );
}

/** A nested create's row: a tenant model's stamped, a tenant's refused. */
function createRow(
  target: string,
  rule: TenantRule,
  row: unknown,
  scope: Scope,
): unknown {
  if (rule.kind === 'self') {
    throw new RpcException({
      code: status.INTERNAL,
      message: `A tenant-scoped client can't create a ${target}: use the platform's unscoped client`,
    });
  }
  if (rule.kind !== 'tenant' && rule.kind !== 'tenantOrGlobal') return row;
  // A row that names its tenant through the relation, not the column, is
  // held by that relation's own filter; adding the column would mix the two
  // input forms Prisma refuses together.
  const throughRelation = Object.entries(scope.relations[target] ?? {}).some(
    ([field, relation]) =>
      isObject(row) &&
      row[field] !== undefined &&
      scope.rules[relation.model]?.kind === 'self',
  );
  return throughRelation ? row : stamped(target, row, scope.organizationId);
}

/** A nested update: its `where` filtered, its data walked further. */
function updateOne(
  target: string,
  list: boolean,
  operation: string,
  one: Record<string, unknown>,
  filter: object | null,
  scope: Scope,
): unknown {
  // A list relation's update names its row; a to-one's may be the bare data.
  if (!list && operation === 'update' && scope.ambiguous[target]?.length) {
    // `{ data: … }` is both the wrapped form and an update of the column.
    throw new RpcException({
      code: status.INTERNAL,
      message: `The tenant-scoped client can't tell the nested update on ${target} apart from its ${scope.ambiguous[target].join(', ')} column: update ${target} at the top level`,
    });
  }
  const wrapped =
    list ||
    operation === 'updateMany' ||
    ('data' in one &&
      Object.keys(one).every((key) => key === 'data' || key === 'where'));
  const where = isObject(one.where) ? one.where : {};
  const data = wrapped ? one.data : one;
  return {
    ...(filter
      ? { where: withFilter(where, filter) }
      : wrapped && one.where
        ? { where }
        : {}),
    data: operation === 'updateMany' ? data : walkData(target, data, scope),
  };
}

type QueryInput = {
  model?: string;
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
};

/**
 * The `$extends` argument that scopes every model query to the caller's
 * tenant. A service's `PrismaService.scoped()` passes it to its own client,
 * which keeps the model types intact.
 *
 * Built only for a caller with a tenant, through `requireTenant`: a Super
 * Admin is refused (`FAILED_PRECONDITION`, "use the platform API"), and so is
 * a job with no tenant. Cross-tenant work goes through `unscoped(reason)`.
 *
 * @example this.$extends(tenantExtension(TENANT_RULES, { relations: RELATIONS, ambiguous: AMBIGUOUS }, context))
 */
export function tenantExtension(
  rules: TenantRules,
  schema: TenantSchema,
  context: CallerContext,
) {
  const organizationId = requireTenant(context);
  const scope: Scope = { ...schema, rules, organizationId };

  return {
    name: 'tenant-scope',
    query: {
      $allModels: {
        $allOperations({ model, operation, args, query }: QueryInput) {
          return query(
            scopedNested(
              model ?? '?',
              operation,
              scopedArgs(
                model ?? '?',
                rules[model ?? ''],
                operation,
                args,
                organizationId,
              ),
              scope,
            ),
          );
        },
      },
    },
  };
}
