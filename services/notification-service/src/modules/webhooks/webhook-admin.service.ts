import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  AuditAction,
  AuditResourceType,
  NOTIFICATION_TYPE_VALUES,
  type CallerContext,
  type NotificationType,
  type NodeEnv,
  isNotificationType,
  MAX_WEBHOOK_URL_LENGTH,
  WEBHOOK_DELIVERY_LIMIT,
  WEBHOOK_ROTATION_OVERLAP_HOURS,
} from '@synapsedesk/contracts';
import {
  auditChanges,
  AuditPublisher,
  MAX_WEBHOOK_ENDPOINTS,
  deniedLiteral,
  privateTargetsAllowed,
  requireTenant,
  type WebhookEventPayload,
} from '@synapsedesk/nest-common';
import {
  fromProtoNotificationType,
  toProtoNotificationType,
  NotificationType as ProtoNotificationType,
} from '@synapsedesk/grpc-proto';
import type {
  CreateWebhookEndpointRequest,
  ListWebhookDeliveriesRequest,
  ListWebhookDeliveriesResponse,
  ListWebhookEndpointsResponse,
  ListWebhookEventTypesResponse,
  TestWebhookEndpointResponse,
  UpdateWebhookEndpointRequest,
  WebhookEndpointResponse,
  WebhookEndpointWithSecretResponse,
} from '@synapsedesk/grpc-proto';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { mapKnownRows } from '../../common/utils/known-rows';
import { WebhookSenderService } from './webhook-sender.service';
import {
  toWebhookDeliveryResponse,
  toWebhookEndpointResponse,
} from './webhook.mapper';

/**
 * Tenant management of webhook endpoints.
 *
 * **Every read and write is scoped to the caller's tenant** — the endpoint id
 * alone never selects a row, so "rotate somebody else's secret" is
 * unexpressible rather than merely refused, the same shape the feed's
 * self-scoping records.
 */
@Injectable()
export class WebhookAdminService {
  private readonly logger = new Logger(WebhookAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: WebhookSenderService,
    private readonly configService: ConfigService,
    private readonly audit: AuditPublisher,
  ) {}

  async list(context: CallerContext): Promise<ListWebhookEndpointsResponse> {
    // A tenant's own list: refuses a Super Admin, whom the scoped client would
    // give every tenant's.
    requireTenant(context);
    const rows = await this.prisma.scoped(context).webhookEndpoint.findMany({
      orderBy: { createdAt: 'asc' },
    });

    return { items: rows.map(toWebhookEndpointResponse) };
  }

  async get(
    endpointId: string,
    context: CallerContext,
  ): Promise<WebhookEndpointResponse> {
    return toWebhookEndpointResponse(await this.load(endpointId, context));
  }

  async create(
    request: CreateWebhookEndpointRequest,
    context: CallerContext,
  ): Promise<WebhookEndpointWithSecretResponse> {
    const db = this.prisma.scoped(context);

    this.assertUrl(request.url);
    const eventTypes = this.assertEventTypes(request.eventTypes);

    // A cap, not a plan dimension — this bounds abuse, not billing, so it is a
    // constant rather than a grant.
    const existing = await db.webhookEndpoint.count();

    if (existing >= MAX_WEBHOOK_ENDPOINTS) {
      throw new RpcException({
        code: status.RESOURCE_EXHAUSTED,
        message: `A workspace can register at most ${MAX_WEBHOOK_ENDPOINTS} webhook endpoints`,
      });
    }

    const secret = newSecret();

    const row = await db.webhookEndpoint.create({
      data: {
        organizationId: requireTenant(context),
        url: request.url,
        description: request.description ?? null,
        eventTypes,
        secret,
      },
    });

    // The URL and what it receives. **Never the secret**, here or on rotate:
    // an audit log readable by `audit.read` is not where a signing key goes.
    this.audit.record(context, {
      action: AuditAction.WEBHOOK_ENDPOINT_CREATED,
      resourceType: AuditResourceType.WEBHOOK_ENDPOINT,
      resourceId: row.id,
      metadata: { url: row.url, eventTypes: row.eventTypes },
    });

    // **The secret rides only here and on rotate — shown once.** A listing
    // that repeated it would make every read of the settings page a copy of
    // the signing key.
    return { endpoint: toWebhookEndpointResponse(row), secret };
  }

  async update(
    request: UpdateWebhookEndpointRequest,
    context: CallerContext,
  ): Promise<WebhookEndpointResponse> {
    const current = await this.load(request.endpointId, context);

    if (request.url !== undefined) this.assertUrl(request.url);

    const eventTypes =
      request.eventTypes === undefined
        ? undefined
        : this.assertEventTypes(request.eventTypes.values);

    const data: Prisma.WebhookEndpointUpdateInput = {
      ...(request.url === undefined ? {} : { url: request.url }),
      // The empty string clears it, stored as no description at all.
      ...(request.description === undefined
        ? {}
        : { description: request.description || null }),
      ...(eventTypes === undefined ? {} : { eventTypes }),
      ...(request.isActive === undefined
        ? {}
        : {
            isActive: request.isActive,
            // A tenant's own enable/disable clears OUR reason and the
            // streak: re-enabling after a fix must not inherit nine strikes
            // from before it.
            disabledReason: null,
            disabledCode: null,
            consecutiveFailures: 0,
          }),
    };
    const row = await this.prisma.scoped(context).webhookEndpoint.update({
      where: { id: current.id },
      data,
    });

    this.audit.record(context, {
      action: AuditAction.WEBHOOK_ENDPOINT_UPDATED,
      resourceType: AuditResourceType.WEBHOOK_ENDPOINT,
      resourceId: row.id,
      // The signing secret is never in `data`: rotating it is its own write.
      metadata: auditChanges(data, current, row),
    });

    return toWebhookEndpointResponse(row);
  }

  async delete(
    endpointId: string,
    context: CallerContext,
  ): Promise<{ deleted: boolean }> {
    const current = await this.load(endpointId, context);

    // Hard delete, cascading the delivery history: an endpoint is a
    // credentialed integration, and "removed" meaning "still listed somewhere"
    // is the wrong surprise for a security surface.
    await this.prisma
      .scoped(context)
      .webhookEndpoint.delete({ where: { id: current.id } });

    this.audit.record(context, {
      action: AuditAction.WEBHOOK_ENDPOINT_DELETED,
      resourceType: AuditResourceType.WEBHOOK_ENDPOINT,
      resourceId: current.id,
      metadata: { url: current.url },
    });

    return { deleted: true };
  }

  async rotateSecret(
    endpointId: string,
    context: CallerContext,
  ): Promise<WebhookEndpointWithSecretResponse> {
    const current = await this.load(endpointId, context);
    const secret = newSecret();

    const row = await this.prisma.scoped(context).webhookEndpoint.update({
      where: { id: current.id },
      data: {
        secret,
        // The overlap as STATE: while the expiry is in the future the sender
        // signs with both, so the customer rolls without dropping events.
        // Rotating twice inside the window forgets the oldest — one previous
        // secret is the overlap, not a history.
        previousSecret: current.secret,
        previousSecretExpiresAt: new Date(
          Date.now() + WEBHOOK_ROTATION_OVERLAP_HOURS * 60 * 60 * 1000,
        ),
      },
    });

    this.audit.record(context, {
      action: AuditAction.WEBHOOK_SECRET_ROTATED,
      resourceType: AuditResourceType.WEBHOOK_ENDPOINT,
      resourceId: row.id,
      metadata: { url: row.url },
    });

    return { endpoint: toWebhookEndpointResponse(row), secret };
  }

  /**
   * `POST …/test` — the delivery path, never a shortcut around it.
   *
   * Same sender, same SSRF guard, same signature. An unguarded "send a test
   * event" is an SSRF endpoint with a friendly name, and a test that skipped
   * the guard would green-light URLs the real path refuses.
   */
  async test(
    endpointId: string,
    context: CallerContext,
  ): Promise<TestWebhookEndpointResponse> {
    const current = await this.load(endpointId, context);
    // The first subscribed type this build knows: a stored one can have been
    // retired by a later build.
    const type = current.eventTypes.find(isNotificationType);
    if (!type) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message:
          'This endpoint subscribes to no event type this version knows. Edit its event types, then send the test again.',
      });
    }

    const payload: WebhookEventPayload = {
      id: `test:${current.id}:${Date.now()}`,
      // A real member of the vocabulary, so a receiver's type switch sees a
      // value it will see again. The `data` flag is what marks it synthetic.
      type,
      occurredAt: new Date().toISOString(),
      organizationId: current.organizationId,
      resourceType: null,
      resourceId: null,
      data: { test: true },
    };

    const outcome = await this.sender.send(current, payload);

    return outcome.delivered
      ? { delivered: true, responseStatus: outcome.statusCode }
      : {
          delivered: false,
          responseStatus: outcome.statusCode,
          error: outcome.error,
        };
  }

  /**
   * An endpoint's deliveries, newest first. One whose status this version
   * doesn't know is left out and logged as an error naming its id and the value.
   */
  async listDeliveries(
    request: ListWebhookDeliveriesRequest,
    context: CallerContext,
  ): Promise<ListWebhookDeliveriesResponse> {
    const current = await this.load(request.endpointId, context);

    // The same `MAX` the gateway's query DTO enforces — shared through the
    // contract so the two clamps cannot drift. The fallback-to-MAX for a
    // missing limit only fires for direct gRPC callers; REST traffic arrives
    // with the DTO's default already applied.
    const limit = Math.min(
      request.limit > 0 ? request.limit : WEBHOOK_DELIVERY_LIMIT.MAX,
      WEBHOOK_DELIVERY_LIMIT.MAX,
    );

    const rows = await this.prisma.scoped(context).webhookDelivery.findMany({
      where: { endpointId: current.id },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return {
      items: mapKnownRows(
        rows,
        toWebhookDeliveryResponse,
        this.logger,
        'webhook delivery',
      ),
    };
  }

  /**
   * The catalog — what a customer can subscribe to.
   *
   * The whole `NotificationType` vocabulary, so "not subscribed" and "never
   * happened" stay distinguishable (known-gap #25, from the provider's side
   * this time).
   */
  listEventTypes(): ListWebhookEventTypesResponse {
    // The order a person reads them in (contracts), never the enum's numbers.
    return { types: NOTIFICATION_TYPE_VALUES.map(toProtoNotificationType) };
  }

  // ---------------------------------------------------------------- Internals

  private async load(endpointId: string, context: CallerContext) {
    // A tenant's own endpoint: refuses a Super Admin, whom the scoped client
    // would let reach every tenant's (and rotate its secret).
    requireTenant(context);
    const row = await this.prisma.scoped(context).webhookEndpoint.findFirst({
      where: { id: endpointId },
    });

    if (!row) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No webhook endpoint with that id',
      });
    }

    return row;
  }

  private assertUrl(url: string): void {
    let parsed: URL;

    try {
      parsed = new URL(url);
    } catch {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'The endpoint URL does not parse',
      });
    }

    // The string checks are a COURTESY, not the control — the URL is resolved
    // at delivery time and DNS can change in between, which is why the real
    // check lives in the sender (the guarded `lookup` for hostnames, the
    // literal check for IP hosts). Refusing the obvious cases here just gives
    // the tenant their error at save time instead of on the first event.
    if (parsed.protocol !== 'https:') {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'Webhook endpoints must be https',
      });
    }

    if (url.length > MAX_WEBHOOK_URL_LENGTH) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `The URL must be at most ${MAX_WEBHOOK_URL_LENGTH} characters`,
      });
    }

    // A private IP LITERAL is refusable now, because for a literal there is no
    // resolution and so no later fact this answer could disagree with. Honors
    // the same development hatch as the sender, so a dev registering their
    // localhost receiver by address is not refused by the save while allowed
    // by the send.
    const allowPrivate = privateTargetsAllowed({
      NODE_ENV: this.configService.get<NodeEnv>('NODE_ENV'),
      flag: this.configService.get<string>('WEBHOOK_ALLOW_PRIVATE_TARGETS'),
    });
    const denied = allowPrivate ? null : deniedLiteral(parsed.hostname);

    if (denied) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `The endpoint host ${denied} is not a public address`,
      });
    }
  }

  /**
   * The three checks the FIELD TYPE cannot make, now that it makes the fourth.
   *
   * `repeated NotificationType` states the vocabulary, which is what removed
   * the membership set and the `as NotificationType[]` that closed this
   * function. What it cannot state is that the list is non-empty, that it holds
   * no duplicates, or that a proto3 enum is OPEN — an int outside the
   * declaration survives the wire and arrives here as `UNRECOGNIZED`, so the
   * unknown check stays and is answered by the bridge rather than by a second
   * copy of the vocabulary.
   */
  private assertEventTypes(
    types: readonly ProtoNotificationType[],
  ): NotificationType[] {
    // **Zero types is refused at creation, never created silently useless** —
    // and an empty list never means "all". Known-gap #25 is what that
    // ambiguity costs from the consuming side.
    if (types.length === 0) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'Subscribe the endpoint to at least one event type',
      });
    }

    const mapped = types.map((type) => ({
      wire: type,
      domain: fromProtoNotificationType(type),
    }));
    const unknown = mapped.filter((entry) => entry.domain === null);

    if (unknown.length > 0) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `Unknown event type(s): ${unknown.map((entry) => entry.wire).join(', ')}`,
      });
    }

    return [...new Set(mapped.flatMap((entry) => entry.domain ?? []))];
  }
}

/** 32 random bytes, hex — unguessable and rotatable, never derived. */
function newSecret(): string {
  return `whsec_${randomBytes(29).toString('hex')}`;
}
