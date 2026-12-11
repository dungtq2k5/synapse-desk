import { Metadata, status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import {
  GRPC_CONTEXT_METADATA,
  type CallerContext,
  type PermissionCode,
  type RequestContext,
  type RequestOrigin,
  type GrpcContextMetadataKey,
} from '@synapsedesk/contracts';

// Re-exported, not redefined: `CallerContext` and `hasIdentity` live in
// `packages/contracts` so the tenant helpers can sit beside them without `contracts`
// importing `grpc-proto` -- that would be a package cycle. Re-exporting keeps
// every `from '@synapsedesk/grpc-proto'` call site working.
//
// `CallerContext` ALSO needs the `import` above: `export … from` creates no
// local binding, and `unpackCallerContext` below uses the type locally.
export { hasIdentity } from '@synapsedesk/contracts';
export type { CallerContext };

// ---- The single round trip for caller context across a service hop.
//
// Pack and unpack live together on purpose. Metadata is stringly-typed, so a
// key only one side knows about does not fail -- it reads back as an empty
// string and the audit row is quietly wrong, or the tenant filter quietly
// absent. Both halves driven by `GRPC_CONTEXT_METADATA` is what stops that.

/**
 * Packs whatever the caller has.
 *
 * Accepts the union so `BaseGrpcClient.call()` needs no second code path: an
 * authenticated controller already passes its full `RequestContext`, and it
 * starts carrying identity across the hop with no change at the call site. An
 * unauthenticated one passes a bare origin and the auth keys are simply absent.
 *
 * This is what makes the tenant filter hard to forget. The alternative — an
 * `organization_id` field on every request message — puts the burden on whoever
 * adds the next RPC, and forgetting it there is a cross-tenant read.
 */
export function packRequestContext(
  origin: RequestOrigin | RequestContext | CallerContext,
): Metadata {
  const metadata = new Metadata();
  metadata.set(GRPC_CONTEXT_METADATA.ip, origin.ip);
  metadata.set(GRPC_CONTEXT_METADATA.userAgent, origin.userAgent);

  if (!isRequestContext(origin)) return metadata;

  // A system call names the system and sends no user id. `Metadata.set` would
  // send `null` as the text "null", which every peer then read as a user id.
  if ('isSystem' in origin && origin.isSystem) {
    metadata.set(GRPC_CONTEXT_METADATA.isSystem, 'true');
  } else if (origin.sub) {
    metadata.set(GRPC_CONTEXT_METADATA.userId, origin.sub);
  }
  // Omitted rather than set to '' when null: a Super Admin genuinely has no
  // tenant, and '' would unpack as a tenant whose id is the empty string.
  if (origin.organizationId) {
    metadata.set(GRPC_CONTEXT_METADATA.organizationId, origin.organizationId);
  }
  metadata.set(GRPC_CONTEXT_METADATA.isSuperAdmin, String(origin.isSuperAdmin));
  metadata.set(
    GRPC_CONTEXT_METADATA.departmentIds,
    JSON.stringify(origin.departmentIds),
  );
  metadata.set(
    GRPC_CONTEXT_METADATA.permissionCodes,
    JSON.stringify(origin.permissionCodes),
  );
  metadata.set(
    GRPC_CONTEXT_METADATA.isEmailVerified,
    String(origin.isEmailVerified),
  );

  return metadata;
}

/** @deprecated Prefer `packRequestContext`, which is a superset. Kept so
 * unauthenticated call sites read as what they are. */
export const packRequestOrigin = packRequestContext;

export function unpackRequestOrigin(metadata?: Metadata): RequestOrigin {
  return {
    ip: readOne(metadata, GRPC_CONTEXT_METADATA.ip),
    userAgent: readOne(metadata, GRPC_CONTEXT_METADATA.userAgent),
  };
}

/**
 * Rebuilds the caller context the gateway packed.
 *
 * Never throws for a missing identity — `sub` comes back null and the caller
 * decides whether that is legal for the RPC in question.
 */
export function unpackCallerContext(metadata?: Metadata): CallerContext {
  const isSystem = readOne(metadata, GRPC_CONTEXT_METADATA.isSystem) === 'true';

  return {
    ...unpackRequestOrigin(metadata),
    ...(isSystem ? { isSystem: true as const } : {}),
    // A system call carries no user id; a missing one is null, never "".
    sub: isSystem
      ? null
      : readOne(metadata, GRPC_CONTEXT_METADATA.userId) || null,
    organizationId:
      readOne(metadata, GRPC_CONTEXT_METADATA.organizationId) || null,
    isSuperAdmin:
      readOne(metadata, GRPC_CONTEXT_METADATA.isSuperAdmin) === 'true',
    departmentIds: readStringList(
      metadata,
      GRPC_CONTEXT_METADATA.departmentIds,
    ),
    permissionCodes: readStringList<PermissionCode>(
      metadata,
      GRPC_CONTEXT_METADATA.permissionCodes,
    ),
    isEmailVerified:
      readOne(metadata, GRPC_CONTEXT_METADATA.isEmailVerified) === 'true',
  };
}

export function readOne(
  metadata: Metadata | undefined,
  key: GrpcContextMetadataKey,
): string {
  return (metadata?.get(key)[0] as string | undefined) ?? '';
}

/**
 * A list of strings packed as JSON. Absent is empty; present but not a JSON
 * list of strings is refused, INTERNAL naming the key.
 *
 * Only `packRequestContext` writes these, so a malformed value is our own bug
 * or tampering. Read as an empty list it would hide as a 403 with no reason
 * anywhere; refused, it fails the call that carries it, and any test.
 */
function readStringList<T extends string = string>(
  metadata: Metadata | undefined,
  key: GrpcContextMetadataKey,
): T[] {
  const raw = readOne(metadata, key);
  if (!raw) return [];

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string')
  ) {
    throw new RpcException({
      code: status.INTERNAL,
      message: `The ${key} metadata is not a JSON list of strings`,
    });
  }

  return value as T[];
}

function isRequestContext(
  value: RequestOrigin | RequestContext | CallerContext,
): value is RequestContext | CallerContext {
  return 'sub' in value;
}
