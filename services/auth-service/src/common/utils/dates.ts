import { DAY_MS } from '@synapsedesk/contracts';
/**
 * Date arithmetic for token and session expiries.
 */

export function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * DAY_MS);
}

export function addMinutes(from: Date, minutes: number): Date {
  return new Date(from.getTime() + minutes * 60 * 1000);
}
