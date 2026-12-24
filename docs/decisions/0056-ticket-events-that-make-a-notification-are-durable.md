# 0056 — Ticket events that make a notification are durable

**Status:** accepted · supersedes the `ticket.*` row of [ADR 0041](./0041-durable-subjects-are-the-ones-with-nothing-to-reconcile-against.md) · **Code:** `packages/nest-common/src/jetstream/jetstream.config.ts`, `services/ticket-service/src/modules/events/ticket-event.publisher.ts`, `services/notification-service/src/modules/in-app/ticket-notification.consumer.ts`

## Decision

Five ticket subjects are published to a JetStream stream, `TICKETS`, and read by notification-service through durable pull consumers: `ticket.assigned`, `ticket.reassigned`, `ticket.escalated`, `ticket.message_created` and `ticket.status_changed`. The other ticket subjects (`created`, `unassigned`, `message_updated`, `message_redacted`) stay on core NATS. The gateway keeps reading all of them on core, for the socket relay and for cache invalidation.

The rule of ADR 0041 is unchanged: reconciliation where the state exists, redelivery where it does not. What changed is which side of it these five are on.

## Why

**ADR 0041 kept `ticket.*` on core because its only consumer was the socket relay,** where a lost broadcast is a client that reconnects and reads again. That stopped being true when notification-service began turning these five into notifications. An event published while notification-service was restarting was gone, and nothing knew a notification should have existed: ticket-service can't see the notification database, and the notification database has no row to notice was missing. No state to reconcile against is the case 0041 gives to redelivery.

**A sweep lost to the stream** for that reason. Reconciling would mean ticket-service keeping, for every event, a mark of whether another service had acted on it: an outbox per event, across two databases. One event already carries such a mark (an escalation, below), because its failure is a promise made to a person. Carrying it for every assignment and every message would rebuild the stream by hand.

**Realtime does not depend on the stream.** Tried on the test broker: a JetStream publish to a captured subject reaches a plain core subscriber and a Nest `@EventPattern` handler; with the stream missing, the publish is refused and core readers still get the event. A core publish to a captured subject is stored too, so an old ticket-service still feeds a new notification-service.

## Consequences

- **A notification survives a notification-service restart.** With the service stopped, a ticket is assigned and nobody is told; the service starts and the person is told, once. `test/system` holds that row.
- **The event's id is the id of the row it describes,** and it is both the `Nats-Msg-Id` and the notification's `eventId`: the message id, the ticket id with its stored `escalatedAt`, the `ticket_status_changes` row id, the `ticket_assignments` row id. A redelivery is absorbed by `@@unique([recipientId, eventId])`; a real repeat is a new row and so a new id. The ids before this were the ticket with its new status or new assignee, which dropped the second "resolved" and the second assignment to the same person, for notifications and for a tenant's webhook alike.
- **An event without the row id keeps the old form of the id** and logs a warning. That is for a rollout with an old ticket-service, and goes when no old publisher remains.
- **The consumers throw.** A handler that caught and logged its own failure would be acked and lost, stream or no stream. `InAppNotificationService.deliver` and `WebhookDispatchService.dispatch` finish the fan-out, then fail naming whom they missed; the redelivery reaches only those. A webhook delivery stored but never queued is queued by its redelivery, once.
- **One subject is handled eight at a time; the rest one at a time.** One at a time keeps order within a subject. `ticket.message_created` never had an order on core, and at one at a time it fell from 404 to 57 notifications a second per pod without a push, and to 5 with one (a push assumed at 150 ms). At eight, over the real stream, it is 182 and 39. Eight and not more because they share the service's one database pool.
- **A runner takes only as many messages as it handles at once.** It fetched far ahead, and the 30 seconds to answer run from the fetch, so a message that was only waiting was redelivered, and after five of those parked without ever failing: 28 deliveries for 25 messages, measured. This held for every durable subject, the email and SMS commands included.
- **`TICKETS` keeps a message seven days.** A WorkQueue stream with no reader keeps everything; a notification a week late is no use. `NOTIFICATIONS`, `AUDIT` and `DLQ` have no age, size or count limit.
- **An escalation is announced until the broker has it.** Its `ticket_status_changes` row carries `unannounced_since`, and `notice_id` when a hand-over wrote a notice; the `answer-handover` job announces again any mark older than a minute. This covers the broker being down and auth-service being down, for every escalation: a lost answer, the AI cap and "Ask a person". The other four subjects are published once: with the broker itself down, they are lost.
- **A poison event is parked, and an outage longer than the retry cycle parks good ones.** Five deliveries with waits of 30, 45, 60 and 90 seconds, 225 seconds in all, then `dlq.<subject>`. Nothing replays the DLQ.
- **A late delivery can describe a state that has moved on.** A retried "is resolved" can arrive after a reopen. Each notification says what happened, not what is, so this is accepted.
- **One redelivery can notify twice:** a message that joined an unread group is remembered on that group's row only, so if its handler worked, the ack was lost, and the person read the group before the redelivery, the message makes a second notification.
- **Either order of rollout works.** With ticket-service first, the old notification-service tells people from core and the stream keeps a copy; the new one finds them already told. A message group read in between is told twice.
