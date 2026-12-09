import { Injectable, Logger } from '@nestjs/common';
import { RequestContext } from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import {
  toProtoOrgStatus,
  type ApplyPlanResponse,
  toPageRequest,
} from '@synapsedesk/grpc-proto';
import { PaginationResponseDto } from '../../common/dto/rest/pagination-response.dto';
import { PlatformGrpcClient } from './platform-grpc.client';
import { PlatformUsageClient } from './platform-usage.client';
import { enrichWithUsage } from './plan-usage.composer';
import {
  toCreatePlatformOrganizationResponseDto,
  toGlobalRolePageDto,
  toListPlatformOrganizationsRequest,
  toListPlatformUsersRequest,
  toPlatformMetricsResponseDto,
  toPlatformOrganizationPageDto,
  toPlatformOrganizationDetailResponseDto,
  toPlatformOrganizationResponseDto,
  toPlatformOrganizationStatusResponseDto,
  toPlatformUserPageDto,
  toApplyPlanResponseDto,
  toCreatePlanRequest,
  toListPlansRequest,
  toSubscriptionPlanPageDto,
  toSubscriptionPlanResponseDto,
  toUpdatePlanRequest,
} from './platform.mapper';
import { toRoleResponseDto } from '../roles/role.mapper';
import {
  CreateGlobalRoleDto,
  CreatePlatformOrganizationDto,
  ListPlatformOrganizationsQueryDto,
  ListGlobalRolesQueryDto,
  ListPlatformUsersQueryDto,
  OffboardOrganizationDto,
  RoleResponseDto,
  SetOrganizationStatusDto,
  UpdatePlatformOrganizationDto,
  CreatePlanDto,
  ListPlansQueryDto,
  UpdatePlanDto,
  FinanceEventsQueryDto,
  AssignPlanDto,
  ReleasePlanDto,
} from './dto/rest/platform.dto';
import {
  CreatePlatformOrganizationResponseDto,
  OffboardResponseDto,
  PlatformMetricsResponseDto,
  PlatformOrganizationDetailResponseDto,
  PlatformOrganizationResponseDto,
  PlatformOrganizationStatusResponseDto,
  PlatformUserResponseDto,
  ApplyPlanResponseDto,
  DeletePlanResponseDto,
  SubscriptionPlanResponseDto,
} from './dto/rest/platform-response.dto';
import type {
  BillingEventsResponseDto,
  FinanceSnapshotResponseDto,
} from './dto/rest/finance-response.dto';
import {
  toBillingEventsResponseDto,
  toFinanceSnapshotResponseDto,
} from './finance.mapper';

/** The platform-admin surface. Returns REST DTOs; the wire stays in the client. */
@Injectable()
export class PlatformService {
  private readonly logger = new Logger(PlatformService.name);

  constructor(
    private readonly platformGrpcClient: PlatformGrpcClient,
    private readonly usageClient: PlatformUsageClient,
  ) {}

  async listOrganizations(
    query: ListPlatformOrganizationsQueryDto,
    context: RequestContext,
  ): Promise<PaginationResponseDto<PlatformOrganizationResponseDto>> {
    return toPlatformOrganizationPageDto(
      await this.platformGrpcClient.listOrganizations(
        toListPlatformOrganizationsRequest(query),
        context,
      ),
    );
  }

  /**
   * The organization and its meters, read side by side: the organization must
   * answer; a usage leg that doesn't is `READ_FAILED` on its meters.
   */
  async getOrganization(
    organizationId: string,
    context: RequestContext,
  ): Promise<PlatformOrganizationDetailResponseDto> {
    const [organization, usage, storage] = await Promise.all([
      this.platformGrpcClient.getOrganization(organizationId, context),
      this.platformGrpcClient
        .getOrganizationUsage(organizationId, context)
        .catch((error: unknown) => {
          this.logger.warn(
            `Usage leg 'auth-service' unavailable: ${formatErrorMsg(error)}`,
          );
          return null;
        }),
      this.usageClient.usageFor([organizationId], context),
    ]);
    return toPlatformOrganizationDetailResponseDto(
      organization,
      usage,
      'value' in storage ? (storage.value.get(organizationId) ?? null) : null,
    );
  }

  async createOrganization(
    dto: CreatePlatformOrganizationDto,
    context: RequestContext,
  ): Promise<CreatePlatformOrganizationResponseDto> {
    return toCreatePlatformOrganizationResponseDto(
      await this.platformGrpcClient.createOrganization(
        {
          name: dto.name,
          slug: dto.slug,
          domain: dto.domain,
          allowedEmailDomains: dto.allowedEmailDomains,
          adminEmail: dto.adminEmail,
          adminFullName: dto.adminFullName,
          maxAgentSeats: dto.maxAgentSeats,
          maxStorageBytes: dto.maxStorageBytes,
          monthlyAiTokenBudget: dto.monthlyAiTokenBudget,
        },
        context,
      ),
    );
  }

  async updateOrganization(
    organizationId: string,
    dto: UpdatePlatformOrganizationDto,
    context: RequestContext,
  ): Promise<PlatformOrganizationResponseDto> {
    return toPlatformOrganizationResponseDto(
      await this.platformGrpcClient.updateOrganization(
        { organizationId, ...dto },
        context,
      ),
    );
  }

  async setStatus(
    organizationId: string,
    dto: SetOrganizationStatusDto,
    context: RequestContext,
  ): Promise<PlatformOrganizationStatusResponseDto> {
    return toPlatformOrganizationStatusResponseDto(
      await this.platformGrpcClient.setStatus(
        {
          organizationId,
          status: toProtoOrgStatus(dto.status),
          reason: dto.reason,
        },
        context,
      ),
    );
  }

  async resetBillingCycle(
    organizationId: string,
    reason: string,
    context: RequestContext,
  ): Promise<PlatformOrganizationResponseDto> {
    return toPlatformOrganizationResponseDto(
      await this.platformGrpcClient.resetBillingCycle(
        organizationId,
        reason,
        context,
      ),
    );
  }

  offboard(
    organizationId: string,
    dto: OffboardOrganizationDto,
    context: RequestContext,
  ): Promise<OffboardResponseDto> {
    return this.platformGrpcClient.offboard(
      organizationId,
      dto.reason,
      context,
    );
  }

  async restore(
    organizationId: string,
    context: RequestContext,
  ): Promise<PlatformOrganizationResponseDto> {
    return toPlatformOrganizationResponseDto(
      await this.platformGrpcClient.restore(organizationId, context),
    );
  }

  async listUsers(
    query: ListPlatformUsersQueryDto,
    context: RequestContext,
  ): Promise<PaginationResponseDto<PlatformUserResponseDto>> {
    return toPlatformUserPageDto(
      await this.platformGrpcClient.listUsers(
        toListPlatformUsersRequest(query),
        context,
      ),
    );
  }

  async listGlobalRoles(
    query: ListGlobalRolesQueryDto,
    context: RequestContext,
  ): Promise<PaginationResponseDto<RoleResponseDto>> {
    return toGlobalRolePageDto(
      await this.platformGrpcClient.listGlobalRoles(
        { page: toPageRequest(query) },
        context,
      ),
    );
  }

  async createGlobalRole(
    dto: CreateGlobalRoleDto,
    context: RequestContext,
  ): Promise<RoleResponseDto> {
    return toRoleResponseDto(
      await this.platformGrpcClient.createGlobalRole(
        {
          name: dto.name,
          description: dto.description,
          permissionCodes: dto.permissionCodes,
        },
        context,
      ),
    );
  }

  async getMetrics(
    context: RequestContext,
  ): Promise<PlatformMetricsResponseDto> {
    return toPlatformMetricsResponseDto(
      await this.platformGrpcClient.getMetrics(context),
    );
  }

  // ----------------------------------------------------------------  Finance

  async getFinanceSnapshot(
    context: RequestContext,
  ): Promise<FinanceSnapshotResponseDto> {
    return toFinanceSnapshotResponseDto(
      await this.platformGrpcClient.getFinanceSnapshot(context),
    );
  }

  async listBillingEvents(
    query: FinanceEventsQueryDto,
    context: RequestContext,
  ): Promise<BillingEventsResponseDto> {
    return toBillingEventsResponseDto(
      await this.platformGrpcClient.listBillingEvents(
        { from: query.from, to: query.to },
        context,
      ),
    );
  }

  // ----------------------------------------------------------------  The plan catalogue

  async listPlans(
    query: ListPlansQueryDto,
    context: RequestContext,
  ): Promise<PaginationResponseDto<SubscriptionPlanResponseDto>> {
    return toSubscriptionPlanPageDto(
      await this.platformGrpcClient.listPlans(
        toListPlansRequest(query),
        context,
      ),
    );
  }

  async getPlan(
    planId: string,
    context: RequestContext,
  ): Promise<SubscriptionPlanResponseDto> {
    return toSubscriptionPlanResponseDto(
      await this.platformGrpcClient.getPlan(planId, context),
    );
  }

  async createPlan(
    dto: CreatePlanDto,
    context: RequestContext,
  ): Promise<SubscriptionPlanResponseDto> {
    return toSubscriptionPlanResponseDto(
      await this.platformGrpcClient.createPlan(
        toCreatePlanRequest(dto),
        context,
      ),
    );
  }

  async updatePlan(
    planId: string,
    dto: UpdatePlanDto,
    context: RequestContext,
  ): Promise<SubscriptionPlanResponseDto> {
    return toSubscriptionPlanResponseDto(
      await this.platformGrpcClient.updatePlan(
        toUpdatePlanRequest(planId, dto),
        context,
      ),
    );
  }

  async deletePlan(
    planId: string,
    context: RequestContext,
  ): Promise<DeletePlanResponseDto> {
    const response = await this.platformGrpcClient.deletePlan(planId, context);

    return { deleted: response.deleted };
  }

  /**
   * The plan projection, composed across two services.
   *
   * `auth-service` answers seats from its own tables; `ingestion-service`
   * answers storage and documents from its. Neither can answer the other's, and
   * auth cannot ask ingestion — ingestion dials auth on every presign, so that
   * edge would close a cycle on the identity leaf. This is the composition
   * layer, which is the whole reason it exists.
   *
   * **Both the dry run AND the apply come through here.** The two must be one
   * pass — a dry run computed by different code from the apply it predicts
   * would be believed exactly when it was wrong — and the auth layer asserts
   * that as an equality of projections. Enriching only the dry run would put
   * the divergence ABOVE the layer that test observes, so the gateway suite
   * asserts the same equality on the enriched pair.
   *
   * @param dryRun writes nothing and returns the projection the apply would act on.
   */
  async applyPlan(
    planId: string,
    dryRun: boolean,
    context: RequestContext,
  ): Promise<ApplyPlanResponseDto> {
    return this.composed(
      await this.platformGrpcClient.applyPlan({ planId, dryRun }, context),
      context,
    );
  }

  /**
   * One organization onto a negotiated plan, or its preview, in apply's shape
   * and composed the same way: storage and documents from ingestion.
   */
  async assignPlan(
    organizationId: string,
    dto: AssignPlanDto,
    dryRun: boolean,
    context: RequestContext,
  ): Promise<ApplyPlanResponseDto> {
    return this.composed(
      await this.platformGrpcClient.assignPlan(
        {
          organizationId,
          planId: dto.planId,
          reason: dto.reason ?? '',
          dryRun,
        },
        context,
      ),
      context,
    );
  }

  /** An assigned organization back to self-service, or its preview. */
  async releasePlan(
    organizationId: string,
    dto: ReleasePlanDto,
    dryRun: boolean,
    context: RequestContext,
  ): Promise<ApplyPlanResponseDto> {
    return this.composed(
      await this.platformGrpcClient.releasePlan(
        { organizationId, reason: dto.reason ?? '', dryRun },
        context,
      ),
      context,
    );
  }

  private async composed(
    response: ApplyPlanResponse,
    context: RequestContext,
  ): Promise<ApplyPlanResponseDto> {
    const projection = toApplyPlanResponseDto(response);
    const usage = await this.usageClient.usageFor(
      projection.subscribers.map((row) => row.organizationId),
      context,
    );
    return enrichWithUsage(projection, usage);
  }
}
