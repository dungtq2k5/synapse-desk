/** @file The persisted webhook vocabularies, shared with clients that render them. */

/**
 * A delivery attempt's terminal-or-not state — persisted on
 * `webhook_deliveries.status`, so it is an enum (§7.3: a persisted domain
 * value gets one) with a proto twin and a bridge.
 */
export enum WebhookDeliveryStatus {
  /** Queued, or between retries. */
  PENDING = 'PENDING',
  /** The receiver answered 2xx. */
  DELIVERED = 'DELIVERED',
  /** Every attempt exhausted; the receiver never accepted it. */
  FAILED = 'FAILED',
}

/**
 * Why WE disabled an endpoint, as data beside `disabledReason`'s sentence.
 * Persisted on `webhook_endpoints.disabled_code`; null when the tenant
 * disabled it themselves.
 */
export enum WebhookDisabledCode {
  /** `WEBHOOK_DISABLE_AFTER_FAILURES` deliveries in a row failed. */
  CONSECUTIVE_FAILURES = 'CONSECUTIVE_FAILURES',
}
