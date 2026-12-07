/**
 * Smoke: one VU per role, two turns each, to prove the scripts against the
 * stack. A failed check fails the run; latency isn't judged here.
 */

import {
  SUMMARY,
  agentTurn,
  liveLoop,
  requesterTurn,
  unexpected,
} from './lib/flows.ts';
import { type Accounts, type Slot, buildSlots, mySlot } from './lib/session.ts';

const accounts = JSON.parse(open(__ENV.ACCOUNTS)) as Accounts;
const COUNTS = { agent: 1, requester: 1, live: 1 };

export const options = {
  scenarios: {
    smoke: {
      executor: 'per-vu-iterations',
      vus: COUNTS.agent + COUNTS.requester + COUNTS.live,
      iterations: 2,
      maxDuration: '2m',
    },
  },
  setupTimeout: '2m',
  ...SUMMARY,
  thresholds: { ...SUMMARY.thresholds, checks: ['rate==1'] },
};

export function setup(): Slot[] {
  return buildSlots(accounts, COUNTS);
}

export default async function (slots: Slot[]): Promise<void> {
  const slot = mySlot(slots);
  if (slot.role === 'agent') agentTurn(slot);
  else if (slot.role === 'requester') requesterTurn(slot);
  else if (slot.role === 'live') await liveLoop(slot, Date.now(), 0);
  else unexpected(slot);
}
