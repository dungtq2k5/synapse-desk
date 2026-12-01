/**
 * A NATS payload as Nest's transport and jnats both put it on the wire:
 * UTF-8 JSON.
 *
 * @example nats.publish(subject, encodeJson({ pattern: subject, data: event }))
 */
export const encodeJson = (value: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(value));
