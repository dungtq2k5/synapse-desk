import { PeerContractError } from '@synapsedesk/grpc-proto';

/**
 * A proto enum field the peer always fills, mapped to its domain value. The
 * zero value, or a number this gateway doesn't know, is the peer's bug: a
 * `PeerContractError` naming the field and what came, which the error filter
 * answers 502 with a generic sentence and logs. A value that slipped past the
 * peer's write validation reaches here as the zero value; the peer logs the
 * original string as it converts it.
 *
 * @example status: requiredEnum('status', ticket.status, fromProtoTicketStatus)
 */
export function requiredEnum<V, D>(
  field: string,
  value: V,
  fromProto: (value: V) => D | null,
): D {
  const mapped = fromProto(value);
  if (mapped !== null) return mapped;

  const got = value === undefined ? 'nothing' : JSON.stringify(value);
  throw new PeerContractError(
    field,
    `A service sent ${got} for ${field}, which always has a value`,
  );
}
