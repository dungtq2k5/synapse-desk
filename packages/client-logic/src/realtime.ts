const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;

/**
 * How long to wait before reconnecting after the `attempt`th refusal in a row:
 * 1 s, doubling, up to 30 s, shortened by up to half at random so clients
 * refused together don't come back together.
 *
 * @example reconnectDelay(2, () => 0) // 4000
 */
export function reconnectDelay(
  attempt: number,
  random: () => number = Math.random,
): number {
  const delay = Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** attempt);
  return delay - delay * 0.5 * random();
}

/** How long a socket emit waits for the gateway's ack. */
export const ACK_TIMEOUT_MS = 10_000;

/** How long without a keystroke before "typing" ends. */
export const TYPING_IDLE_MS = 3000;

/**
 * How often "typing" is said again while it goes on: the gateway relays it
 * with a 5 s life (and at most every 2 s), so one signal per burst would
 * vanish from the other side mid-sentence.
 */
export const TYPING_REFRESH_MS = 2000;

/** How long a new conversation waits for its first answer before giving up. */
export const OPENING_ANSWER_MS = 90_000;

/** How often a client without a socket looks for the answer it asked for. */
export const ANSWER_REFETCH_MS = 4_000;

/** What a client says while a connection that was live is down. */
export const LIVE_PAUSED = {
  title: 'Live updates paused',
  description:
    'Reconnecting… New messages will appear when you’re back online.',
};

/**
 * How long after the drop {@link LIVE_PAUSED} is shown and announced: a shorter
 * drop says nothing, so the page doesn't move twice for it.
 */
export const LIVE_PAUSED_AFTER_MS = 2_000;
