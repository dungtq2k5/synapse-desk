/**
 * Load: a busy office, every person with a socket open for the whole run.
 *
 * - **100 agents**, each opening a ticket of their own every 30–60 s and
 *   answering it half the time (taking it first when it isn't theirs).
 * - **200 requesters**, each looking at their request every 2–3 minutes,
 *   writing on it half the time, and reading their notifications.
 * - **10 live pairs**, an agent replying every 30 s on a ticket the
 *   requester's socket has joined: the reply-to-socket time.
 *
 * About 15 requests a second through the gateway. `LOAD_DURATION` (default
 * `10m`) sets the length. The only scenario with thresholds: `stress` and
 * `ai` are measurements.
 */

import { sleep } from 'k6';
import exec from 'k6/execution';
import {
  SUMMARY,
  agentTurn,
  holdSocket,
  liveLoop,
  requesterTurn,
  unexpected,
} from './lib/flows.ts';
import { type Accounts, type Slot, buildSlots, mySlot } from './lib/session.ts';

const accounts = JSON.parse(open(__ENV.ACCOUNTS)) as Accounts;
const COUNTS = { agent: 100, requester: 200, live: 10 };
const DURATION = __ENV.LOAD_DURATION || '10m';
const between = (low: number, high: number) => () =>
  (low + Math.random() * (high - low)) * 1000;

export const options = {
  scenarios: {
    office: {
      executor: 'constant-vus',
      vus: COUNTS.agent + COUNTS.requester + COUNTS.live,
      duration: DURATION,
      gracefulStop: '30s',
    },
  },
  setupTimeout: '5m',
  ...SUMMARY,
  // Loose against the 2026-12-07 baseline (p95 30 ms, p99 44 ms, reply to
  // socket p95 69 ms, no failures), because the machine is shared: a run that
  // crosses these is a regression, not noise.
  thresholds: {
    ...SUMMARY.thresholds,
    http_req_duration: ['p(95)<150', 'p(99)<400'],
    reply_to_socket: ['p(95)<300'],
    http_req_failed: ['rate<0.001'],
    rate_limited: ['count==0'],
  },
};

export function setup(): Slot[] {
  return buildSlots(accounts, COUNTS);
}

/** Minutes or seconds, as k6 writes a duration. */
function ms(duration: string): number {
  const match = /^(\d+)(m|s)$/.exec(duration);
  if (!match)
    throw new Error(`LOAD_DURATION must be like 10m or 90s: ${duration}`);
  return Number(match[1]) * (match[2] === 'm' ? 60_000 : 1000);
}

export default async function (slots: Slot[]): Promise<void> {
  const endAt = exec.scenario.startTime + ms(DURATION) - 5_000;
  // One long iteration per VU. One that comes round again near the end waits
  // out the run rather than return at once, which k6 would repeat in a loop.
  if (Date.now() >= endAt - 60_000) {
    // Past the end by a second, so k6 has stopped starting iterations.
    sleep(
      Math.max(0, exec.scenario.startTime + ms(DURATION) - Date.now()) / 1000 +
        1,
    );
    return;
  }
  const slot = mySlot(slots);
  if (slot.role === 'agent')
    await holdSocket(slot.agent, endAt, between(30, 60), () =>
      agentTurn(slot, 0.5),
    );
  else if (slot.role === 'requester')
    await holdSocket(slot.requester, endAt, between(120, 180), () =>
      requesterTurn(slot, 0.5),
    );
  else if (slot.role === 'live') await liveLoop(slot, endAt, 30_000);
  else unexpected(slot);
}
