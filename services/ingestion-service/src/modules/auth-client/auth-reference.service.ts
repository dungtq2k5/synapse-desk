import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ClientGrpc, RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { firstValueFrom, timeout } from 'rxjs';
import {
  AUTH_GRPC_CLIENT,
  CallerContext,
  DEPARTMENT_SERVICE_NAME,
  DepartmentServiceClient,
  GRPC_DEADLINE_MS,
  ORGANIZATION_SERVICE_NAME,
  OrganizationServiceClient,
  packRequestContext,
  fromProtoAiModelTier,
  requireProtoTimestamp,
  readAnalyticsRangeDays,
  listOrganizationTimezones,
  assertResolves,
  notInWorkspace,
} from '@synapsedesk/grpc-proto';
import {
  DEFAULT_AI_MODEL_TIER,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENTS_PER_TENANT,
  systemContext,
  type AiModelTier,
} from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';

/** What auth-service holds about a tenant's AI: see `getAiEntitlement`. */
export type AiEntitlement = {
  budgetMicros: bigint;
  billingCycleStart: Date;
  aiModelTier: AiModelTier | null;
};

/**
 * Validates the ids this service stores but does not own, and reads the one
 * entitlement it enforces.
 *
 * The quota answer needs both services: `max_storage_bytes` lives on
 * `organizations` in auth-service, the used bytes are `SUM(file_size_bytes)`
 * over `documents` here. One scalar crosses the wire, not a growing sum.
 */
// Checked at WRITE time and never again: `documents.created_by_id` and
// `department_documents.department_id` point into `postgres_auth`, a different
// physical database, so no foreign key can enforce them. Domain A only
// soft-deletes, so a reference that resolved once cannot later dangle.
@Injectable()
export class AuthReferenceService implements OnModuleInit {
  private readonly logger = new Logger(AuthReferenceService.name);

  private departmentService!: DepartmentServiceClient;
  private organizationService!: OrganizationServiceClient;

  constructor(@Inject(AUTH_GRPC_CLIENT) private readonly client: ClientGrpc) {}

  onModuleInit(): void {
    this.departmentService = this.client.getService<DepartmentServiceClient>(
      DEPARTMENT_SERVICE_NAME,
    );
    this.organizationService =
      this.client.getService<OrganizationServiceClient>(
        ORGANIZATION_SERVICE_NAME,
      );
  }

  /**
   * Confirms every department id resolves IN THE CALLER'S TENANT.
   *
   * Tenant scoping is the point rather than mere existence: auth-service
   * scopes `GetDepartment` to the tenant in the context packed below, so
   * a valid id belonging to another organization comes back NOT_FOUND. Without
   * that, an admin could scope a document to a department in somebody else's
   * workspace — and since `department_ids` is exactly what the retrieval filter
   * matches on, that is a cross-tenant disclosure dressed as a scoping change.
   */
  async assertDepartmentsExist(
    departmentIds: string[],
    context: CallerContext,
  ): Promise<void> {
    // Sequential rather than `Promise.all`, deliberately: the list is short — a
    // document belongs to a handful of departments — and the FIRST bad id is
    // what the caller needs named. Parallel would race several rejections and
    // report whichever one lost.
    for (const departmentId of new Set(departmentIds)) {
      await assertResolves(
        () =>
          firstValueFrom(
            this.departmentService
              .getDepartment({ id: departmentId }, packRequestContext(context))
              .pipe(timeout(GRPC_DEADLINE_MS)),
          ),
        notInWorkspace('department', departmentId),
        `department ${departmentId}`,
      );
    }
  }

  /**
   * The tenant's storage entitlement, in bytes.
   *
   * Read fresh on every presign rather than cached. It is one small RPC on a
   * path that is about to sign a URL for a 25 MB upload, and a cached limit is
   * exactly what goes stale the moment Stripe writes a new plan — which is
   * precisely when a customer expects their new quota to work.
   */
  async getStorageLimitBytes(context: CallerContext): Promise<number> {
    try {
      const organization = await firstValueFrom(
        this.organizationService
          .getCurrentOrganization({}, packRequestContext(context))
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      return organization.maxStorageBytes;
    } catch (error) {
      this.logger.error(
        `Could not read the storage entitlement: ${formatErrorMsg(error)}`,
      );

      // FAILS CLOSED. An unreadable quota must not mean "unlimited" — that is
      // the one direction which lets a tenant blow past a limit nobody could
      // check, and it would do so silently.
      throw new RpcException({
        code: status.UNAVAILABLE,
        message: 'Could not verify the storage quota',
      });
    }
  }

  /**
   * How far back this tenant may look, in days — `min(platform, plan)`.
   *
   * **The one limit whose narrowing is retroactive**, and the one that must
   * resolve identically in `ticket-service`. A window honored on one analytics
   * page and not the other is worse than no window: the answer would depend on
   * which page the tenant opened, and neither number would be wrong on its own.
   * `analytics-window.contract.ts` is the shared test that pins the two
   * together; this method is one of its two subjects.
   *
   * @throws RpcException `UNAVAILABLE` when the organization cannot be read.
   */
  getAnalyticsRangeDays(context: CallerContext): Promise<number> {
    return readAnalyticsRangeDays(this.organizationService, context);
  }

  /**
   * The most documents this tenant may hold, composed like every other limit.
   *
   * `min(platform ceiling, plan grant)` — there is no tenant override for the
   * count, so the composition is two layers rather than three. `?? 0` on the
   * grant for the reason the byte limits use it: the column is NOT NULL and the
   * proto field is not `optional`, so absent is a wire that lost a field, and
   * refusing is the loud direction.
   *
   * **Rides the same call as the storage quota** and is therefore free.
   *
   * @throws RpcException `UNAVAILABLE` when the organization cannot be read.
   */
  async getDocumentCountLimit(context: CallerContext): Promise<number> {
    try {
      const organization = await firstValueFrom(
        this.organizationService
          .getCurrentOrganization({}, packRequestContext(context))
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      return Math.min(
        MAX_DOCUMENTS_PER_TENANT,
        // **`?? 0` decides how the fail-closed path FAILS, not whether it
        // fails.** The field is non-optional, so under the shipped loader
        // options it is always a number and this never fires. Under
        // `defaults: false` it would be `undefined` — and the difference is a
        // clean `RESOURCE_EXHAUSTED` the caller can read, versus `exceedsLimit`
        // refusing a `NaN` ceiling and surfacing as a 500. Both refuse; only
        // one of them is answerable.
        organization.maxDocumentUploads ?? 0,
      );
    } catch (error) {
      this.logger.error(
        `Could not read the document count limit: ${formatErrorMsg(error)}`,
      );

      // FAILS CLOSED, like every other limit here: an unreadable ceiling must
      // not mean "unlimited".
      throw new RpcException({
        code: status.UNAVAILABLE,
        message: 'Could not verify the document count limit',
      });
    }
  }

  /**
   * The largest document this tenant will accept.
   *
   * `min(platform ceiling, tenant override, plan grant)` — every layer narrows
   * and no layer widens, so a tenant that has configured nothing gets whatever
   * its plan grants, bounded by the platform.
   *
   * **Rides the same call as the storage quota** and is therefore free: the
   * override travels on `OrganizationResponse`, which the presign path was
   * already fetching.
   *
   * @throws RpcException `UNAVAILABLE` when the organization cannot be read.
   */
  async getDocumentSizeLimitBytes(context: CallerContext): Promise<number> {
    try {
      const organization = await firstValueFrom(
        this.organizationService
          .getCurrentOrganization({}, packRequestContext(context))
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      // **The `??` is the guard, and removing it fails OPEN.** Absent means the
      // tenant configured nothing — the normal state. Without the fallback the
      // operand is `undefined`, `Math.min` returns `NaN`, and `sizeBytes > NaN`
      // is FALSE — so every size check passes and the limit is gone. It reads
      // like a redundant default; it is the only thing between an unset
      // override and an unlimited upload.
      //
      // `?? 0` fails the other way and is louder: it refuses every upload for
      // every tenant that never touched the setting.
      //
      // The PLAN grant is a third argument, and its `?? 0` means the OPPOSITE
      // of the override's fallback one line up. The column is NOT NULL and the
      // proto field is not `optional`, so absent is never a tenant's choice
      // here — it is a wire that lost a field.
      //
      // Measured, because the two fallbacks look interchangeable and are not.
      // Under the shipped loader options (`defaults: true`) an absent
      // non-optional int64 arrives as `0` and this `??` never fires; under
      // `defaults: false` it arrives as `undefined`, and without the fallback
      // the whole `min` is `NaN` and every size check passes. See
      // `loader-defaults.spec.ts`. `?? MAX_DOCUMENT_BYTES` would be the
      // tempting symmetry and would hand out the widest limit on the platform
      // exactly when the narrowing layer went missing.
      return Math.min(
        MAX_DOCUMENT_BYTES,
        organization.maxDocumentBytesOverride ?? MAX_DOCUMENT_BYTES,
        // The same guard and the same reason as `getDocumentCountLimit`: it
        // chooses a readable refusal over a thrown comparison, and it is the
        // reason to keep it rather than delete it as unreachable.
        organization.maxDocumentBytes ?? 0,
      );
    } catch (error) {
      this.logger.error(
        `Could not read the document size limit: ${formatErrorMsg(error)}`,
      );

      // FAILS CLOSED, for the reason the storage quota does: an unreadable
      // limit must not mean "unlimited". Resolving to the platform ceiling
      // would be the tempting middle ground and is still wrong — it hands a
      // tenant that narrowed its limit the wide one precisely when the check
      // could not run.
      throw new RpcException({
        code: status.UNAVAILABLE,
        message: 'Could not verify the document size limit',
      });
    }
  }

  /**
   * The tenant's AI entitlement: the allowance, the cycle it applies to and
   * the model tier, `null` when auth-service sent none this build knows.
   *
   * All in one read because all are on `organizations` and the quota key
   * needs the cycle start: two calls would be two round trips for one row, and
   * would open a window where the budget came from one cycle and the key from
   * another.
   *
   * `monthly_ai_token_budget` is denominated in tokens by its NAME and in
   * MICROS by its meaning (RDM §1.14) — the column name is kept for continuity
   * while the value is read as "the tenant's monthly AI allowance". Converting
   * it here rather than at each call site is what stops one service treating it
   * as tokens and another as money.
   */
  async getAiEntitlement(context: CallerContext): Promise<AiEntitlement> {
    try {
      // `GetOrganizationEntitlements`, not `GetCurrentOrganization`
      // The latter ships a tenant's name, slug, allowed email domains
      // and onboarding state on a call that reads two numbers, and it invites
      // a gate to start depending on a field that has nothing to do with
      // entitlements.
      const entitlements = await firstValueFrom(
        this.organizationService
          .getOrganizationEntitlements({}, packRequestContext(context))
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      return {
        budgetMicros: BigInt(entitlements.monthlyAiTokenBudget),
        // A missing cycle start would share one Redis key across every cycle,
        // so it throws here and the catch below refuses the request.
        billingCycleStart: requireProtoTimestamp(
          entitlements.billingCycleStart,
          'billingCycleStart',
        ),
        aiModelTier: fromProtoAiModelTier(entitlements.aiModelTier),
      };
    } catch (error) {
      this.logger.error(
        `Could not read the AI entitlement: ${formatErrorMsg(error)}`,
      );

      // FAILS CLOSED, like the storage quota. An unreadable allowance must not
      // mean "unlimited".
      throw new RpcException({
        code: status.UNAVAILABLE,
        message: 'Could not verify the AI allowance',
      });
    }
  }

  /**
   * The tenant's AI TIER, read over gRPC.
   *
   * Read over gRPC rather than from a column this service does not own, and
   * cached by `AiSettingsService` against `billing.entitlements_changed` — so
   * the hot path is a map lookup and a downgrade still takes effect on the next
   * request rather than at the end of a TTL.
   *
   * **Falls back to the DEFAULT tier when auth-service cannot be reached**,
   * which is the opposite of how the AI budget behaves two methods up. The
   * asymmetry is deliberate: an unreadable BUDGET must fail closed, because
   * guessing "unlimited" spends money that may not exist. An unreadable TIER
   * fails to FAST — the cheaper model — so the failure costs answer quality
   * rather than money, and refusing the request outright would take AI down
   * for every tenant whenever auth-service hiccuped.
   */
  async getAiModelTier(context: CallerContext): Promise<AiModelTier> {
    try {
      const organization = await firstValueFrom(
        this.organizationService
          .getCurrentOrganization({}, packRequestContext(context))
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      // `?? DEFAULT` rather than `||`: the enum's UNSPECIFIED maps to null,
      // which is the same "we could not read it" case the empty string used to
      // signal — and falling back to the cheap tier is the safe direction. The
      // expensive one would be chosen for every tenant on a read failure.
      return (
        fromProtoAiModelTier(organization.aiModelTier) ?? DEFAULT_AI_MODEL_TIER
      );
    } catch (error) {
      // An error, not a warning: the tenant is then served the default tier's
      // model, and a run of answers from the wrong model should be traceable.
      this.logger.error(
        `Could not read the AI tier for organization ${context.organizationId}; falling back to ${DEFAULT_AI_MODEL_TIER}: ${formatErrorMsg(error)}`,
      );

      return DEFAULT_AI_MODEL_TIER;
    }
  }

  /**
   * Tenant timezones for a set of ids.
   *
   * Called by the daily rollup jobs, which run across every tenant that had
   * activity rather than on behalf of a caller. Bulk, so one run costs one
   * round trip rather than one per tenant.
   *
   * **Returns a MAP, and an id missing from it means "use the default".** A
   * tenant deleted between the job reading its own tables and asking here is an
   * ordinary race, and the caller already has to handle a tenant that never set
   * a timezone — one code path for both.
   *
   * An outage throws UNAVAILABLE rather than answering an empty map, so the
   * run fails and is recorded as failed, and writes nothing. Nothing is lost:
   * the rollup rebuilds its days from the source rows, so the next run within
   * the trailing window recomputes them, and a backfill covers a longer gap.
   * An empty map would have bucketed every tenant in UTC and kept it.
   */
  listOrganizationTimezones(
    organizationIds: string[],
  ): Promise<Map<string, string>> {
    return listOrganizationTimezones(this.organizationService, organizationIds);
  }

  /**
   * Each tenant's BILLING CYCLE START, in bulk.
   *
   * **Reconciling against the wrong cycle is worse than not reconciling.**
   * `QuotaCounterService` keys on `quota:{org}:{cycleStartEpoch}`, so a
   * corrected total written under someone else's cycle lands on a key the gate
   * never reads, while the real key keeps its drift. The sweep logs success and
   * fixes nothing.
   *
   * **So a tenant missing from the answer is SKIPPED by the caller**, never
   * guessed at, and a failed call throws UNAVAILABLE rather than answering an
   * empty map: the run is recorded as failed instead of as a success that
   * reconciled nobody, and the next hourly run corrects the drift.
   *
   * A deleted tenant is in `deleted`, not `cycles`: it has nothing to
   * reconcile, and the caller skips it without the warning an unknown one
   * gets.
   */
  async listOrganizationCycles(
    organizationIds: string[],
  ): Promise<{ cycles: Map<string, Date>; deleted: Set<string> }> {
    if (organizationIds.length === 0) {
      return { cycles: new Map(), deleted: new Set() };
    }

    try {
      const response = await firstValueFrom(
        this.organizationService
          .listOrganizationCycles(
            { organizationIds },
            packRequestContext(systemContext(null)),
          )
          .pipe(timeout(GRPC_DEADLINE_MS)),
      );

      return {
        cycles: new Map(
          response.items
            .filter((item) => !item.deleted)
            .map((item) => [
              item.organizationId,
              requireProtoTimestamp(
                item.billingCycleStart,
                'billingCycleStart',
              ),
            ]),
        ),
        deleted: new Set(
          response.items
            .filter((item) => item.deleted)
            .map((item) => item.organizationId),
        ),
      };
    } catch (error) {
      this.logger.error(
        `Could not resolve billing cycles for ${organizationIds.length} ` +
          `tenant(s): ${formatErrorMsg(error)}`,
      );

      throw new RpcException({
        code: status.UNAVAILABLE,
        message: 'Could not resolve the tenants’ billing cycles',
      });
    }
  }
}
