/**
 * A peer's message broke its contract: a field it must always set is missing,
 * or an enum it must always fill arrived as the zero value or an unknown
 * number. The peer's bug, never the caller's.
 *
 * Transport-free: it carries the field and a message for the log, and each
 * edge decides what its own client sees. The gateway answers 502 with a
 * generic sentence and logs `message`; a gRPC service lets it surface as an
 * unhandled error, as any Error does.
 *
 * @example throw new PeerContractError('createdAt', 'Received a message without the required createdAt')
 */
export class PeerContractError extends Error {
  constructor(
    /** The field the peer broke, as the mapper names it: for the log. */
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'PeerContractError';
  }
}
