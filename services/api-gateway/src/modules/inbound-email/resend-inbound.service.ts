import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { isRetryableResendError } from '@synapsedesk/core';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { MetricsRegistry } from '../metrics/metrics.registry';
import { MAX_INBOUND_BODY_LENGTH } from '../../common/config/dto.config';
import { VALIDATION_PIPE_OPTIONS } from '../../common/config/validation.config';
import { InboundEmailDto } from './dto/rest/inbound-email.dto';
import { InboundEmailService, InboundOutcome } from './inbound-email.service';
import {
  RESEND_INBOUND_CLIENT,
  type ResendInboundClient,
} from './resend-inbound.client';
import { toMappedInboundEmail } from './resend-inbound.mapper';

/** A signed source for one remote attachment, fetched once routing has a ticket. */
export type RemoteAttachmentSource = { sourceUrl: string; expiresAt: Date };

/** The Standard Webhooks headers Resend signs a delivery with. */
export const RESEND_SIGNATURE_HEADERS = {
  id: 'svix-id',
  timestamp: 'svix-timestamp',
  signature: 'svix-signature',
} as const;

/**
 * Webhook exits that happen before, or instead of, `accept()`. Every other
 * `outcome` label is an `InboundOutcome`.
 */
export enum ResendWebhookOutcome {
  NO_RAW_BODY = 'no_raw_body',
  REJECTED_SIGNATURE = 'rejected_signature',
  IGNORED_EVENT = 'ignored_event',
  FETCH_FAILED = 'fetch_failed',
  INVALID_PAYLOAD = 'invalid_payload',
}

/** What one webhook delivery carries into the handler. */
export type ResendWebhookDelivery = {
  /** The exact bytes received — the signature is over these, never a re-serialisation. */
  rawBody: Buffer | undefined;
  /** Reads one request header. */
  header: (name: string) => string | undefined;
};

/**
 * The longest signed URL passed on to storage-service — validator.js's default
 * `isURL` bound, measured: a 2 100-character https URL is refused at it.
 */
export const MAX_SOURCE_URL_LENGTH = 2_084;

/** The response body of every 200. */
export type ResendWebhookAck = {
  received: true;
  outcome: ResendWebhookOutcome | InboundOutcome;
};

/**
 * Turns one Resend `email.received` delivery into an `accept()` call.
 *
 * Every exit increments `inbound_email_webhook_total{outcome}` exactly once:
 *
 * | Exit | HTTP | `outcome` |
 * | :--- | :--- | :--- |
 * | no raw body (a bootstrap without `rawBody: true`) | 401 | `no_raw_body` |
 * | a missing `svix-*` header, or `verify()` throws | 401 | `rejected_signature` |
 * | a verified event that is not `email.received` | 200 | `ignored_event` |
 * | a retryable fetch error (429, 5xx, network) | 503 | — (Resend redelivers; counted as `fetch_failed`) |
 * | a fetch error a retry will not change (404, 401) | 200 | `fetch_failed` |
 * | the mapped mail fails the DTO's constraints | 200 | `invalid_payload` |
 * | `accept()` ran | 200 | its `InboundOutcome` |
 *
 * **Nothing unauthenticated causes work.** The signature is checked before any
 * call to Resend or any gRPC peer, and nothing from a rejected body is logged.
 *
 * **200 after verification unless a retry can help.** Resend redelivers any
 * non-2xx for about 17.6 hours, so a mail this system decided to drop, a mail
 * that cannot pass validation, and a fetch that will fail identically all answer
 * 200 and are visible in the counter instead.
 */
@Injectable()
export class ResendInboundService {
  private readonly logger = new Logger(ResendInboundService.name);

  private readonly webhookSecret: string;
  private readonly inboundDomain: string;

  constructor(
    @Inject(RESEND_INBOUND_CLIENT)
    private readonly resend: ResendInboundClient,
    private readonly inbound: InboundEmailService,
    private readonly metrics: MetricsRegistry,
    configService: ConfigService,
  ) {
    this.webhookSecret = configService.getOrThrow<string>(
      'RESEND_WEBHOOK_SECRET',
    );
    this.inboundDomain = configService.getOrThrow<string>(
      'INBOUND_EMAIL_DOMAIN',
    );
  }

  /**
   * Handles one delivery; see the class docblock for every exit.
   *
   * @throws UnauthorizedException when the body is missing or the signature
   * does not verify.
   * @throws ServiceUnavailableException when fetching the mail failed in a way
   * a later retry can fix.
   */
  async handle(delivery: ResendWebhookDelivery): Promise<ResendWebhookAck> {
    if (!delivery.rawBody) {
      // A CONFIGURATION failure, not a caller one — `rawBody: true` missing from
      // `NestFactory.create`. Saying so is what stops somebody regenerating a
      // secret that was never the problem.
      this.logger.error(
        'Resend webhook received no raw body — NestFactory must be created with `rawBody: true`',
      );
      return this.reject(ResendWebhookOutcome.NO_RAW_BODY);
    }

    const event = this.verify(delivery.rawBody, delivery.header);
    if (!event) return this.reject(ResendWebhookOutcome.REJECTED_SIGNATURE);

    if (event.type !== 'email.received') {
      return this.ok(ResendWebhookOutcome.IGNORED_EVENT);
    }

    const { email_id: emailId } = event.data;
    const { data: email, error } =
      await this.resend.emails.receiving.get(emailId);

    if (error || !email) {
      const detail = error
        ? `${error.name} (${error.statusCode ?? 'no status'})`
        : 'an empty response';

      if (error && isRetryableResendError(error)) {
        this.logger.warn(
          `Could not fetch inbound mail ${emailId}, asking Resend to retry: ${detail}`,
        );
        this.count(ResendWebhookOutcome.FETCH_FAILED);

        throw new ServiceUnavailableException('Inbound mail fetch failed');
      }

      // A 404 or a wrongly scoped key fails identically on every retry, so it is
      // answered 200 and left to the counter; the log line names the cause.
      this.logger.error(
        `Could not fetch inbound mail ${emailId}, dropping it: ${detail}`,
      );
      return this.ok(ResendWebhookOutcome.FETCH_FAILED);
    }

    const mapped = toMappedInboundEmail(event, email, this.inboundDomain);

    if (mapped.tenantRecipientCount > 1) {
      this.logger.warn(
        `Inbound mail ${emailId} reached ${mapped.tenantRecipientCount} tenant addresses; routing by the first`,
      );
    }

    if (mapped.fields.bodyTruncated) {
      this.logger.warn(
        `Inbound mail ${emailId} had a body over ${MAX_INBOUND_BODY_LENGTH} characters; it was shortened`,
      );
    }

    // **Validated by hand, because nothing else will.** This object is built
    // here, not received as a `@Body()`, so the global pipe never sees it.
    const dto = plainToInstance(InboundEmailDto, mapped.fields);
    const errors = await validate(dto, VALIDATION_PIPE_OPTIONS);

    if (errors.length > 0) {
      // The constraint names, never the values — the body is sender-controlled.
      this.logger.warn(
        `Inbound mail ${emailId} failed validation on: ${errors
          .map((failure) => failure.property)
          .join(', ')}`,
      );
      return this.ok(ResendWebhookOutcome.INVALID_PAYLOAD);
    }

    return this.ok(
      await this.inbound.accept(dto, {
        fetchAttachmentUrls: () => this.fetchAttachmentUrls(emailId),
      }),
    );
  }

  /**
   * The signed download URL of each of a mail's attachments, by Resend id.
   *
   * **Called by `accept` after routing, never here.** A mail that turns out to
   * be unroutable, from a refused sender, or opening a ticket drops every
   * attachment anyway, and a list call spent on it competes with the next mail's
   * fetch under the account's rate limit.
   *
   * - **`limit: 100`**, the SDK's maximum; the default of 20 would silently miss
   *   page two on a larger mail. If `has_more` is still true the rest are simply
   *   absent from the map, and `accept` names them as dropped.
   * - **A URL is only passed on if storage-service could accept it**: `https:`
   *   and at most {@link MAX_SOURCE_URL_LENGTH} characters. Anything else is
   *   absent from the map, which drops that file by name rather than failing.
   * - **A list error is classified like the mail fetch.** Retryable → 503, so
   *   Resend redelivers before anything is written; otherwise an empty map, so
   *   every attachment is named as dropped and the mail is still delivered —
   *   the mail matters more than its attachments.
   *
   * @throws ServiceUnavailableException for a retryable list error.
   */
  private async fetchAttachmentUrls(
    emailId: string,
  ): Promise<Map<string, RemoteAttachmentSource>> {
    const { data, error } = await this.resend.emails.receiving.attachments.list(
      { emailId, limit: 100 },
    );

    if (error || !data) {
      const detail = error
        ? `${error.name} (${error.statusCode ?? 'no status'})`
        : 'an empty response';

      if (error && isRetryableResendError(error)) {
        this.logger.warn(
          `Could not list the attachments of ${emailId}, asking Resend to retry: ${detail}`,
        );
        this.count(ResendWebhookOutcome.FETCH_FAILED);

        throw new ServiceUnavailableException('Inbound attachment list failed');
      }

      this.logger.error(
        `Could not list the attachments of ${emailId}; delivering the mail without them: ${detail}`,
      );
      return new Map();
    }

    if (data.has_more) {
      this.logger.warn(
        `Inbound mail ${emailId} has more attachments than one page; the rest are named as dropped`,
      );
    }

    const sources = new Map<string, RemoteAttachmentSource>();
    for (const attachment of data.data) {
      const url = attachment.download_url;
      if (!url.startsWith('https://') || url.length > MAX_SOURCE_URL_LENGTH) {
        continue;
      }
      sources.set(attachment.id, {
        sourceUrl: url,
        expiresAt: new Date(attachment.expires_at),
      });
    }

    return sources;
  }

  /** The verified event, or `null` for a missing header or a bad signature. */
  private verify(
    rawBody: Buffer,
    header: (name: string) => string | undefined,
  ): ReturnType<ResendInboundClient['webhooks']['verify']> | null {
    const id = header(RESEND_SIGNATURE_HEADERS.id);
    const timestamp = header(RESEND_SIGNATURE_HEADERS.timestamp);
    const signature = header(RESEND_SIGNATURE_HEADERS.signature);

    if (!id || !timestamp || !signature) return null;

    try {
      return this.resend.webhooks.verify({
        payload: rawBody.toString('utf8'),
        headers: { id, timestamp, signature },
        webhookSecret: this.webhookSecret,
      });
    } catch (error) {
      // `verify()` THROWS on a bad signature or a stale timestamp. Nothing about
      // the body is logged: an unauthenticated caller wrote every byte of it.
      this.logger.warn(`Resend webhook rejected: ${formatErrorMsg(error)}`);
      return null;
    }
  }

  private count(outcome: ResendWebhookOutcome | InboundOutcome): void {
    this.metrics.inboundEmailWebhook.inc({ outcome });
  }

  private ok(outcome: ResendWebhookOutcome | InboundOutcome): ResendWebhookAck {
    this.count(outcome);

    return { received: true, outcome };
  }

  private reject(outcome: ResendWebhookOutcome): never {
    this.count(outcome);

    throw new UnauthorizedException('Signature could not be verified');
  }
}
