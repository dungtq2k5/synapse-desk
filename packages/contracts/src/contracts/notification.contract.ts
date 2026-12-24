/**
 * @file The NATS contract between any service and notification-service (Domain E).
 *
 * Import these on both ends of a subject: NATS is untyped on the wire, so a
 * renamed field is a compile error here and a silent `undefined` without it.
 *
 * Notifications travel over NATS rather than gRPC because they are background
 * side effects — a caller never waits for an email provider's round trip.
 */

import type { InboundRejectionReason } from './inbound-email.contract';
import type { AlertThreshold } from '../configs/ai-pricing.config';
import type { LimitAlertDimension } from '../configs/limit-alerts.config';
import type { PermissionCode } from '../configs/rbac.config';

/**
 * Subjects for {@link SendEmailCommand}, {@link SendSmsCommand} and
 * {@link CreateInAppNotificationCommand}: all three durable (JetStream), and
 * nothing replies.
 */
export const NOTIFICATION_PATTERNS = {
  sendEmail: 'notification.email.send',
  sendSms: 'notification.sms.send',
  /** In-app notifications, the subject notification-service subscribes to. */
  createInApp: 'notification.in_app.create',
} as const;

export type NotificationPattern =
  (typeof NOTIFICATION_PATTERNS)[keyof typeof NOTIFICATION_PATTERNS];

/** Which template to render. The value doubles as the discriminant. */
export enum EmailTemplateName {
  WELCOME = 'WELCOME',
  /**
   * Someone tried to sign up with an address that already has an account.
   *
   * Sent to that address instead of an error to the caller, at most once an
   * hour per address.
   */
  SIGN_UP_ATTEMPT = 'SIGN_UP_ATTEMPT',
  /**
   * The one-time reply to mail this system refused
   *
   * Rate-limited to one per address per day.
   */
  INBOUND_REJECTED = 'INBOUND_REJECTED',
  EMAIL_VERIFICATION = 'EMAIL_VERIFICATION',
  PASSWORD_RESET = 'PASSWORD_RESET',
  /** A new organization's first admin: set a password to sign in. */
  ORGANIZATION_CREATED = 'ORGANIZATION_CREATED',
  PASSWORD_CHANGED = 'PASSWORD_CHANGED',
  INVITATION = 'INVITATION',
  SECURITY_ALERT = 'SECURITY_ALERT',
  /** A budget threshold crossing. */
  QUOTA_ALERT = 'QUOTA_ALERT',
  /** A seat, storage or document-count threshold crossing. */
  LIMIT_ALERT = 'LIMIT_ALERT',
  /**
   * A failed payment, with the retry date.
   *
   * The one template in this list where the tenant LOSES ACCESS if they do
   * nothing, which is why it carries a deadline rather than a percentage.
   */
  PAYMENT_FAILED = 'PAYMENT_FAILED',
  /** Entitlements changed — framed as "your plan was updated". */
  PLAN_CHANGED = 'PLAN_CHANGED',
}

export enum SmsTemplateName {
  PHONE_VERIFICATION = 'PHONE_VERIFICATION',
}

/**
 * Where a request came from, quoted back in security mail so an unexpected
 * message is actionable — "Chrome on macOS, 203.0.113.7".
 */
export type NotificationOrigin = {
  ip: string;
  userAgent: string;
};

/**
 * What one email says, discriminated by {@link EmailTemplateName}.
 *
 * The `template` picks the arm, so each template's own `data` shape is checked
 * at the publish site. A producer writes this; the identity that makes it a
 * {@link SendEmailCommand} is added by whoever sends it.
 */
export type EmailContent =
  | {
      template: EmailTemplateName.INBOUND_REJECTED;
      to: string;
      data: {
        /** Why it was refused, in words a sender can act on. */
        reason: InboundRejectionReason;
        /** Where they should go instead. */
        portalUrl: string;
        organizationName: string | null;
      };
    }
  | {
      template: EmailTemplateName.WELCOME;
      to: string;
      data: {
        fullName: string;
        organizationName: string | null;
        origin: NotificationOrigin;
      };
    }
  | {
      template: EmailTemplateName.ORGANIZATION_CREATED;
      to: string;
      data: {
        fullName: string;
        organizationName: string;
        setPasswordUrl: string;
        expiresInDays: number;
      };
    }
  | {
      template: EmailTemplateName.SIGN_UP_ATTEMPT;
      to: string;
      data: {
        fullName: string;
        origin: NotificationOrigin;
        /** The address holds `MAX_PASSWORD_ACCOUNTS_PER_ADDRESS` accounts with a
         * password, so the attempt was refused for that too. Optional: a
         * message published before the field existed renders without it. */
        atAccountCap?: boolean;
      };
    }
  | {
      template: EmailTemplateName.EMAIL_VERIFICATION;
      to: string;
      data: {
        fullName: string;
        code: string;
        expiresInMinutes: number;
      };
    }
  | {
      template: EmailTemplateName.PASSWORD_RESET;
      to: string;
      data: {
        fullName: string;
        /**
         * One labeled link per tenant that holds this address.
         *
         * A single-tenant user gets a one-element array.
         */
        links: { organizationName: string; url: string }[];
        expiresInMinutes: number;
        origin: NotificationOrigin;
      };
    }
  | {
      template: EmailTemplateName.PASSWORD_CHANGED;
      to: string;
      data: {
        fullName: string;
        revokedSessionCount: number;
        origin: NotificationOrigin;
      };
    }
  | {
      template: EmailTemplateName.INVITATION;
      to: string;
      data: {
        organizationName: string;
        /** The inviter, by name. Without it the mail reads as phishing. */
        inviterName: string;
        roleNames: string[];
        acceptUrl: string;
        expiresAt: string;
        origin: NotificationOrigin;
      };
    }
  | {
      template: EmailTemplateName.SECURITY_ALERT;
      to: string;
      data: {
        fullName: string;
        headline: string;
        detail: string;
        origin: NotificationOrigin;
      };
    }
  | {
      template: EmailTemplateName.QUOTA_ALERT;
      to: string;
      data: {
        fullName: string;
        /** e.g. "AI budget 80% used". */
        headline: string;
        /**
         * What happens next, not just the percentage — e.g. "at 100%, all
         * self-service questions will route to your agents".
         */
        detail: string;
      };
    }
  | {
      template: EmailTemplateName.LIMIT_ALERT;
      to: string;
      data: {
        fullName: string;
        /** e.g. "Storage 80% used". */
        headline: string;
        /** What is refused at 100%, in the tenant's terms. */
        detail: string;
      };
    }
  | {
      template: EmailTemplateName.PAYMENT_FAILED;
      to: string;
      data: {
        fullName: string;
        /**
         * WHEN Stripe tries again, or `null` when it will not.
         *
         * The field that makes this actionable: "we will retry on the 14th" and
         * "this was the last attempt" are different emails, and a tenant who
         * cannot tell them apart cannot decide whether to do anything today.
         *
         * **`| null` is load-bearing**, not defensive. The renderer branches on
         * it, and that branch IS the template — typing it `string` forced a cast
         * in the only test that exercised the final-attempt case, which is where
         * a type is being argued with rather than used.
         */
        nextAttempt: string | null;
      };
    }
  | {
      template: EmailTemplateName.PLAN_CHANGED;
      to: string;
      data: {
        fullName: string;
        planName: string;
        /** What changed, in the tenant's terms rather than column names. */
        summary: string;
      };
    };

/**
 * One email to send: its {@link EmailContent} plus the identity of the send.
 *
 * **`sendId` is what makes a retry safe.** notification-service derives the
 * provider idempotency key and the RFC `Message-ID` from it, so a redelivery
 * of this command sends byte-identical headers under the same key and the
 * provider returns the first result instead of a second mail. It is minted per
 * ACT, never derived from the content: two identical security alerts on one
 * day are two sends, and a content hash would collapse them into one.
 *
 * The auth publisher sets it to the uuid it hands JetStream as `Nats-Msg-Id`,
 * so one value names the message on both sides of the broker.
 *
 * @example { sendId: '1f534452-8ae0-4367-bae9-2e4feafb73e7', template: EmailTemplateName.EMAIL_VERIFICATION, to: 'a@b.test', data: { fullName: 'A', code: '123456', expiresInMinutes: 10 } }
 */
export type SendEmailCommand = EmailContent & { sendId: string };

export type SendSmsCommand = {
  template: SmsTemplateName.PHONE_VERIFICATION;
  to: string;
  data: {
    code: string;
    expiresInMinutes: number;
  };
};

// ---------------------------------------------------------------- In-app notifications — Domain E's table, published to before it exists

/**
 * The `type` values a notification can carry — RDM Table 23.
 *
 * The producer, `GET /notifications?type=` and preference resolution all key on
 * these exact strings. Values mirror the NATS subject that causes them.
 */
export const NOTIFICATION_TYPES = {
  ticketAssigned: 'ticket.assigned',
  ticketReassigned: 'ticket.reassigned',
  ticketEscalated: 'ticket.escalated',
  ticketStatusChanged: 'ticket.status_changed',
  ticketMessageCreated: 'ticket.message_created',
  quotaThreshold: 'quota.threshold',
  /**
   * A LEVEL crossing — seats, storage or document count.
   *
   * Separate from `quotaThreshold` on purpose: the two are produced by
   * different mechanisms (a meter that resets, an alarm that re-arms) and a
   * tenant may reasonably want one and not the other. Preference resolution
   * keys on this value, so collapsing them removes that choice.
   */
  limitThreshold: 'limit.threshold',
  /** A payment Stripe could not take. The only one with a deadline. */
  paymentFailed: 'billing.payment_failed',
  /** Entitlements changed — a subscription, or a plan edit applied. */
  planChanged: 'billing.plan_changed',
  /**
   * A tenant's webhook endpoint was auto-disabled after sustained failure.
   *
   * Exists because an endpoint that silently stops is worse than one that
   * noisily does — the disable must be told, not just recorded. Produced by
   * notification-service ITSELF — the one type with no NATS producer, because
   * the thing that happened is inside the delivery arm.
   */
  webhookEndpointDisabled: 'webhook.endpoint_disabled',
} as const;

export type NotificationType =
  (typeof NOTIFICATION_TYPES)[keyof typeof NOTIFICATION_TYPES];

/**
 * Every type, in the order a person reads them: by subject (tickets, then AI
 * and plan limits, then billing, then webhooks), as `NOTIFICATION_TYPES`
 * declares them. Every list a person sees keeps this order; a type added to
 * `NOTIFICATION_TYPES` takes its place here by where it is declared.
 */
export const NOTIFICATION_TYPE_VALUES: NotificationType[] =
  Object.values(NOTIFICATION_TYPES);

/**
 * Whether a stored value is a notification type this build knows. A later
 * build can retire one, so an unknown stored type is expected.
 *
 * @example isNotificationType('ticket.assigned') // true
 */
export function isNotificationType(value: unknown): value is NotificationType {
  return (NOTIFICATION_TYPE_VALUES as unknown[]).includes(value);
}

/** The catch-all key in `notification_preferences` — RDM Table 25. */
export const PREFERENCE_WILDCARD_TYPE = '*';

/** A preference row's type: one notification type, or every one (`*`). */
export type PreferenceType = NotificationType | typeof PREFERENCE_WILDCARD_TYPE;

/** Every preference type, the wildcard first. */
export const PREFERENCE_TYPE_VALUES: readonly PreferenceType[] = [
  PREFERENCE_WILDCARD_TYPE,
  ...NOTIFICATION_TYPE_VALUES,
];

export enum NotificationPriority {
  /**
   * Declared by RDM Table 23 and still inert — nothing branches on it, so it
   * behaves as `NORMAL`.
   */
  LOW = 'LOW',
  NORMAL = 'NORMAL',
  /**
   * **The PUSH gate**, which admits `HIGH` and above.
   *
   * No longer a synonym for `NORMAL`, and the distinction is now the only
   * thing separating a notification that reaches a phone from one that does
   * not — nothing else in the tree reads it. The stale version of this comment
   * said both levels were inert, which is the sentence somebody consults
   * before choosing a priority for a new producer: it argued, correctly given
   * what it claimed, that raising a type to `HIGH` would achieve nothing.
   * `ticket.assigned` sat at `NORMAL` for exactly that reason.
   */
  HIGH = 'HIGH',
  /** Bypasses quiet hours and digest batching (RDM Table 25). */
  CRITICAL = 'CRITICAL',
}

/** Every priority, for validating one that arrives untyped. */
export const NOTIFICATION_PRIORITIES = Object.values(NotificationPriority);

/**
 * Where a device token came from — `device_tokens.platform`.
 *
 * **An `enum`, and a proto enum on the wire**, because it is a PERSISTED DOMAIN
 * VALUE: written to a column, crossing a service boundary, one declaration both
 * ends read (development-conventions §7.3). The `as const` form is for a key
 * namespace or a wire-literal map — `CACHE_SCOPES`, `REALTIME_EVENTS` — matched
 * literally by a client, which this is not.
 *
 * The first version of this was `as const` with a hand-written `asDevicePlatform`
 * narrowing the gRPC edge. That is exactly the shape §7.3 and
 * `notification.proto` both record having removed: *"the wire format rejects an
 * unknown value before any handler runs, which is a stronger gate than a runtime
 * check somebody has to remember to write."* The bridge in `mappers/enums.ts`
 * now does it, and `Record<D, P>` makes a fourth platform a compile error rather
 * than a string that flows through.
 */
export enum DevicePlatform {
  IOS = 'IOS',
  ANDROID = 'ANDROID',
  WEB = 'WEB',
}

export type SendPushCommand = {
  title: string;
  body: string;
  /** Where the tap goes. The same value the in-app row carries. */
  data: {
    /**
     * `NotificationType`, which is a string union — so it satisfies FCM's
     * string-only payload while keeping the guarantee a bare `string` throws
     * away.
     */
    notificationType: NotificationType;
    /**
     * `NotificationResourceType` **or the empty string**, and the union is the
     * honest type rather than the tidy one.
     *
     * A command need not name a resource, FCM's payload cannot hold `null`, and
     * `''` is what the producer writes for "none". Narrowing to
     * `NotificationResourceType` would be a lie about a value that really does
     * occur; `string` would merely be vague. The empty string is doing real
     * work here, and the type says so.
     */
    resourceType: NotificationResourceType | '';
    resourceId: string;
    actionUrl: string;
  };
  /**
   * Set for a push a later one should replace rather than stack under: the
   * notification's group key. Sent as Android's collapse key and notification
   * tag.
   */
  collapseKey?: string;
};

/** RDM Table 24 — the transports a notification can take. */
export enum NotificationChannel {
  IN_APP = 'IN_APP',
  EMAIL = 'EMAIL',
  SMS = 'SMS',
  /**
   * FCM, one delivery row per PERSON rather than per device.
   *
   * `notification_deliveries` is unique on `(notificationId, channel)`, and
   * that is the design rather than a limit to work around: the table answers
   * *"did we tell this person, and if not why"*, and that question has one
   * answer per person however many phones they own. Per-device outcome lives on
   * `device_tokens`, which is the row that actually gets deleted.
   */
  PUSH = 'PUSH',
  /**
   * One POST per EVENT to a tenant-registered endpoint.
   *
   * **Not a user channel** — the destination belongs to the organization, not
   * to a person, which is why it appears nowhere in
   * {@link PREFERENCE_CHANNELS} and writes `webhook_deliveries` rather than
   * `notification_deliveries`: this table answers "did we tell this person"
   * and a webhook is not telling a person anything.
   */
  WEBHOOK = 'WEBHOOK',
}

/** The channels a USER can express a preference for — Table 25, not Table 24. */
export const PREFERENCE_CHANNELS = [
  NotificationChannel.IN_APP,
  NotificationChannel.EMAIL,
  NotificationChannel.SMS,
  /**
   * Every existing user is opted IN the moment this ships, because a missing
   * preference row is deliberately permissive. That is the intended reading —
   * the real opt-in happened when they installed the app and granted the OS
   * permission — and it is stated here rather than arrived at by omission.
   */
  NotificationChannel.PUSH,
  // **`WEBHOOK` is absent because it is not a USER channel, and permanently
  // so.** The endpoint belongs to the organization; a per-user preference over
  // a tenant-level integration would either do nothing or silently break the
  // whole tenant's integration, and neither is a setting anybody wants. This
  // is not "unimplemented" — the implementation exists and the absence
  // survives it. Pinned by `notification.contract.spec.ts`.
] as const;

/** RDM Table 24. `SENT` is not `READ`, and neither is `DELIVERED`. */
export enum DeliveryStatus {
  PENDING = 'PENDING',
  SENT = 'SENT',
  /** Confirmed by the provider — needs delivery webhooks, so unused today. */
  DELIVERED = 'DELIVERED',
  FAILED = 'FAILED',
  /** The valuable one. Always carries a `skipReason`. */
  SKIPPED = 'SKIPPED',
  BOUNCED = 'BOUNCED',
}

/** Why a delivery did not happen — RDM Table 24. Read back to answer "why didn't I get an email?". */
export enum DeliverySkipReason {
  USER_PREFERENCE = 'USER_PREFERENCE',
  QUIET_HOURS = 'QUIET_HOURS',
  UNVERIFIED_ADDRESS = 'UNVERIFIED_ADDRESS',
  ALREADY_SEEN_IN_APP = 'ALREADY_SEEN_IN_APP',
  RATE_LIMITED = 'RATE_LIMITED',
}

/** RDM Table 25 — batching mode. Only `IMMEDIATE` and `OFF` act today. */
export enum DigestMode {
  IMMEDIATE = 'IMMEDIATE',
  /** Read by the resolver; the SCHEDULER is deferred. */
  HOURLY = 'HOURLY',
  DAILY = 'DAILY',
  OFF = 'OFF',
}

/**
 * Where a resolved preference came from.
 *
 * The UI renders `DEFAULT` and `WILDCARD` as "inherited" rather than as a
 * choice the user made.
 */
export enum PreferenceSource {
  /** A row for this exact (type, channel). */
  EXPLICIT = 'EXPLICIT',
  /** A row for `'*'` on this channel — "stop emailing me about anything". */
  WILDCARD = 'WILDCARD',
  /** No row at all. Permissive by design: a new account receives everything. */
  DEFAULT = 'DEFAULT',
}

/** What a notification is ABOUT — RDM Table 23's `resource_type`. */
export enum NotificationResourceType {
  TICKET = 'TICKET',
  DOCUMENT = 'DOCUMENT',
  USER = 'USER',
  ORGANIZATION = 'ORGANIZATION',
}

/**
 * Who receives a notification.
 *
 * Use `users` whenever the producer knows the recipients; `permission` only
 * when it genuinely cannot, since resolving a permission reaches everyone who
 * holds it.
 */
export type NotificationAudience =
  /**
   * Resolved by auth-service. Quota alerts, and ticket escalations.
   *
   * Set `departmentId` to narrow it to one queue — without it, every holder in
   * the tenant is notified.
   */
  | { kind: 'permission'; permission: PermissionCode; departmentId?: string }
  /** The producer knows exactly who. Every ticket event. */
  | { kind: 'users'; userIds: string[] };

/**
 * `data` on a `paymentFailed` command: what auth-service's dunning sends and
 * the email reads. Stripe's event names no decline reason, so there is none.
 */
export type PaymentFailedData = {
  /** The day Stripe tries again, or `null` after the final attempt. */
  nextAttempt: string | null;
  /** In the currency's smallest unit. */
  amountDue: number;
  currency: string;
  attemptCount: number;
};

/** `data` on every ticket notification: where it leads. */
export type TicketNotificationData = { ticketId: string; ticketNumber: number };

/** `data` on each notification type, as its producer sends it. */
export type NotificationData = {
  [NOTIFICATION_TYPES.ticketAssigned]: TicketNotificationData;
  [NOTIFICATION_TYPES.ticketReassigned]: TicketNotificationData;
  [NOTIFICATION_TYPES.ticketEscalated]: TicketNotificationData;
  [NOTIFICATION_TYPES.ticketStatusChanged]: TicketNotificationData;
  [NOTIFICATION_TYPES.ticketMessageCreated]: TicketNotificationData;
  [NOTIFICATION_TYPES.quotaThreshold]: { threshold: AlertThreshold };
  [NOTIFICATION_TYPES.limitThreshold]: {
    dimension: LimitAlertDimension;
    threshold: AlertThreshold;
  };
  [NOTIFICATION_TYPES.paymentFailed]: PaymentFailedData;
  /** Nothing: the billing page it leads to shows the plan. */
  [NOTIFICATION_TYPES.planChanged]: undefined;
  [NOTIFICATION_TYPES.webhookEndpointDisabled]: {
    endpointId: string;
    url: string;
    reason: string;
  };
};

/** What makes notifications: the first part of a {@link NotificationEventId}. */
export type NotificationEventSource =
  | Extract<NotificationType, `ticket.${string}`>
  | 'quota'
  | 'limit'
  | 'dunning'
  | 'plan-changed'
  | 'webhook-disabled';

/**
 * What a notification and a webhook delivery are made once for: the thing that
 * happened, named by its producer. A type and not a `string`, so a generated
 * UUID, which would make every redelivery a new notification, doesn't compile,
 * in a test either.
 *
 * @example const eventId: NotificationEventId = `ticket.message_created:${messageId}`;
 */
export type NotificationEventId = `${NotificationEventSource}:${string}`;

/** A failed payment, by Stripe's event: its retries are one notification. */
export function dunningEventId(stripeEventId: string): NotificationEventId {
  return `dunning:${stripeEventId}`;
}

/** One change of an organization's plan. */
export function planChangedEventId(
  organizationId: string,
  changeId: string,
): NotificationEventId {
  return `plan-changed:${organizationId}:${changeId}`;
}

/** An endpoint disabled, by the delivery that tipped it over. */
export function webhookDisabledEventId(
  endpointId: string,
  deliveryId: string,
): NotificationEventId {
  return `webhook-disabled:${endpointId}:${deliveryId}`;
}

/**
 * A request to write one in-app notification per resolved recipient: a union
 * by `type`, so `data` is what that type carries.
 */
export type CreateInAppNotificationCommand<
  T extends NotificationType = NotificationType,
> = T extends NotificationType ? CommandOf<T> : never;

type CommandOf<T extends NotificationType> = {
  organizationId: string;

  /**
   * The originating event — `ticket.assigned`, one of {@link NOTIFICATION_TYPES}.
   *
   * Never the transport subject: `?type=` filtering and preference resolution
   * both key on this, and a constant value makes both useless.
   */
  type: T;

  audience: NotificationAudience;

  /**
   * Idempotency key, unique per `(recipient_id, event_id)` in Domain E.
   *
   * Derive it from the event; a generated uuid makes every redelivery a new
   * notification.
   */
  eventId: NotificationEventId;

  title: string;
  body: string;
  priority: NotificationPriority;
  occurredAt: string;

  /** Who caused it. Excluded from the recipients. */
  actorId?: string;

  /** Relative SPA path — `/tickets/1042`. */
  actionUrl?: string;

  resourceType?: NotificationResourceType;
  resourceId?: string;

  /**
   * Collapse key — e.g. `ticket:{ticketId}:message`.
   *
   * An unread notification with the same key for the same recipient is
   * incremented rather than duplicated.
   */
  groupKey?: string;
} & (NotificationData[T] extends undefined
  ? { data?: undefined }
  : { data: NotificationData[T] });

// ----------------------------------------------------------------  Real-time — notification-service publishes, the gateway relays

/**
 * Subjects the gateway subscribes to in order to push a notification down a
 * socket.
 *
 * The socket is a delivery optimization, not a channel of record: write the row
 * first and emit fire-and-forget, so a disconnected user still finds the
 * notification on next load.
 */
export const NOTIFICATION_REALTIME_PATTERNS = {
  /** A new row was written. */
  created: 'notification.created',
  /** An existing row was COALESCED — same group key, higher count. */
  updated: 'notification.updated',
  /** Read or archived, so a second tab can catch up. */
  read: 'notification.read',
} as const;

export type NotificationRealtimePattern =
  (typeof NOTIFICATION_REALTIME_PATTERNS)[keyof typeof NOTIFICATION_REALTIME_PATTERNS];

/** The row, as the SPA needs it — enough to render and deep-link without a fetch. */
export type NotificationRealtimePayload = {
  organizationId: string;
  recipientId: string;
  notificationId: string;
  /** The originating event, as {@link CreateInAppNotificationCommand.type} carried it. */
  type: NotificationType;
  priority: NotificationPriority;
  title: string;
  body: string | null;
  data: Record<string, unknown>;
  actionUrl: string | null;
  groupKey: string | null;
  groupCount: number;
  occurredAt: string;
};

/** A state change a notification goes through: the client renders them differently. */
export type NotificationStateChange = 'read' | 'archived';

/** A read/archive state change, fanned to every socket the user has open. */
export type NotificationReadPayload = {
  recipientId: string;
  /** The rows affected. Empty when the change was "mark everything read". */
  notificationIds: string[];
  change: NotificationStateChange;
  /** The authoritative unread total, so a client never has to compute it. */
  unreadCount: number;
  /**
   * When the database counted it (ISO 8601): a client keeps the newest count
   * it's been given, from whichever path, and drops an older one that arrives
   * later.
   */
  countedAt: string;
};
