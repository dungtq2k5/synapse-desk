import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  type CreateInAppNotificationCommand,
  systemContext,
  WebhookDeliveryStatus,
} from '@synapsedesk/contracts';
import { isUniqueConstraintViolation } from '@synapsedesk/core';
import {
  WEBHOOK_BACKOFF_MS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_QUEUE,
  formatErrorMsg,
  type WebhookEventPayload,
} from '@synapsedesk/nest-common';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** What a queued job carries: the row is the record, the job is a pointer. */
export type WebhookJobData = { deliveryId: string };

/**
 * One event → one delivery row and one queued POST per subscribed endpoint.
 *
 * **Called at the TOP of `deliver()`, before the actor filter and before the
 * empty-audience return — and that placement is load-bearing.** Those branches
 * are people rules: "never notify the actor" is about not telling a person
 * what they just did. An integration is not a person; it wants the event
 * BECAUSE somebody did something. Hooked below them, a self-assigned ticket —
 * which produces zero notification rows by design, measured by the system
 * test — would silently never reach the tenant's endpoint, with no row, no
 * error, and nothing to look at.
 */
@Injectable()
export class WebhookDispatchService {
  private readonly logger = new Logger(WebhookDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(WEBHOOK_QUEUE) private readonly queue: Queue<WebhookJobData>,
  ) {}

  /**
   * Stores and queues one delivery per subscribed endpoint, each once however
   * often the command arrives. An endpoint that fails doesn't stop the others.
   *
   * @returns the endpoints not queued, named for an error message; delivered
   * again, the command queues only those.
   */
  async dispatch(command: CreateInAppNotificationCommand): Promise<string[]> {
    const db = this.prisma.scoped(systemContext(command.organizationId));
    const missed: string[] = [];
    let endpoints: { id: string }[];
    try {
      endpoints = await db.webhookEndpoint.findMany({
        where: { isActive: true, eventTypes: { has: command.type } },
        select: { id: true },
      });
    } catch (error) {
      this.logger.error(
        `Could not read the webhook endpoints of ${command.organizationId} for ${command.type}: ${formatErrorMsg(error)}`,
      );
      return ['its webhook endpoints'];
    }

    for (const { id } of endpoints) {
      try {
        await this.enqueue(command, id);
      } catch (error) {
        this.logger.error(
          `Could not queue ${command.type} for webhook endpoint ${id}: ${formatErrorMsg(error)}`,
        );
        missed.push(`webhook endpoint ${id}`);
      }
    }
    return missed;
  }

  private async enqueue(
    command: CreateInAppNotificationCommand,
    endpointId: string,
  ): Promise<void> {
    const db = this.prisma.scoped(systemContext(command.organizationId));
    // `(endpointId, eventId)` is unique, so a second arrival of one event finds
    // the first one's row, if that is still to be sent.
    const delivery = await db.webhookDelivery
      .create({
        data: {
          endpointId,
          eventId: command.eventId,
          eventType: command.type,
          status: WebhookDeliveryStatus.PENDING,
          occurredAt: new Date(command.occurredAt),
          // Through `InputJsonValue`: Prisma's JSON input type cannot
          // absorb `Record<string, unknown>` directly, and the payload is by
          // construction JSON — it exists to be serialized once and signed.
          payload: WebhookDispatchService.payloadFor(
            command,
          ) as unknown as Prisma.InputJsonValue,
        },
        select: { id: true },
      })
      .catch((error: unknown) => {
        if (!isUniqueConstraintViolation(error)) throw error;
        return db.webhookDelivery.findUnique({
          where: {
            endpointId_eventId: { endpointId, eventId: command.eventId },
            status: WebhookDeliveryStatus.PENDING,
          },
          select: { id: true },
        });
      });
    if (!delivery) return;

    await this.queue.add(
      'deliver',
      { deliveryId: delivery.id },
      {
        // The row's own id, so a row stored but never queued gets its job on
        // the next delivery, and one already queued doesn't get a second.
        jobId: delivery.id,
        attempts: WEBHOOK_MAX_ATTEMPTS,
        backoff: { type: 'exponential', delay: WEBHOOK_BACKOFF_MS },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    );
  }

  /** The payload the processor sends — built once, from the ROW plus command data. */
  static payloadFor(
    command: Pick<
      CreateInAppNotificationCommand,
      | 'eventId'
      | 'type'
      | 'occurredAt'
      | 'organizationId'
      | 'resourceType'
      | 'resourceId'
      | 'data'
    >,
  ): WebhookEventPayload {
    // **No `title`, no `body` — ever.** They are product copy: written for a
    // person, in one language, changed whenever somebody improves a sentence.
    // In an integration payload every copy edit becomes a breaking API change
    // for every customer parsing it — and they would parse it, because it
    // would be the only human-readable field.
    return {
      id: command.eventId,
      type: command.type,
      occurredAt: command.occurredAt,
      organizationId: command.organizationId,
      resourceType: command.resourceType ?? null,
      resourceId: command.resourceId ?? null,
      data: command.data ?? {},
    };
  }
}
