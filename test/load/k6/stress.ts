/**
 * Stress: the agents' and requesters' turns with no think time, at a rising
 * arrival rate, until latency or errors climb.
 *
 * One turn is 3–7 requests. The rate climbs from 5 to 200 turns a second over
 * 13 minutes; k6 stops the run early once p95 has stayed over 2 s, or more
 * than 5% of requests have failed, for 30 s: the point where it broke, and a
 * guard for the machine. No sockets: this is the HTTP path's limit.
 */

import { SUMMARY, agentTurn, requesterTurn } from './lib/flows.ts';
import { type Accounts, type Slot, buildSlots, mySlot } from './lib/session.ts';

const accounts = JSON.parse(open(__ENV.ACCOUNTS)) as Accounts;
const COUNTS = { agent: 100, requester: 200, live: 0 };
const VUS = COUNTS.agent + COUNTS.requester;

export const options = {
  scenarios: {
    climb: {
      executor: 'ramping-arrival-rate',
      startRate: 5,
      timeUnit: '1s',
      preAllocatedVUs: VUS,
      maxVUs: VUS,
      stages: [
        { target: 10, duration: '1m' },
        { target: 25, duration: '2m' },
        { target: 50, duration: '2m' },
        { target: 100, duration: '2m' },
        { target: 150, duration: '3m' },
        { target: 200, duration: '3m' },
      ],
    },
  },
  setupTimeout: '5m',
  ...SUMMARY,
  thresholds: {
    ...SUMMARY.thresholds,
    http_req_duration: [
      { threshold: 'p(95)<2000', abortOnFail: true, delayAbortEval: '30s' },
    ],
    http_req_failed: [
      { threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '30s' },
    ],
  },
};

export function setup(): Slot[] {
  return buildSlots(accounts, COUNTS);
}

export default function (slots: Slot[]): void {
  const slot = mySlot(slots);
  if (slot.role === 'agent') agentTurn(slot);
  else if (slot.role === 'requester') requesterTurn(slot);
}
