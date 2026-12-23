import type { SessionResponseDto } from '@synapsedesk/api-client';
import { deviceName } from './sign-in';

/** The genders a profile offers, in order, each with its words. */
export const GENDERS = [
  ['FEMALE', 'Female'],
  ['MALE', 'Male'],
  ['OTHER', 'Other'],
  ['UNSPECIFIED', 'Prefer not to say'],
] as const;
export type Gender = (typeof GENDERS)[number][0];

/** A gender a profile offers, or '' for none (an unknown one included). */
export function genderOf(value: string | null | undefined): Gender | '' {
  return GENDERS.find(([gender]) => gender === value)?.[0] ?? '';
}

const PHONE = /^\+[1-9]\d{6,14}$/;

/**
 * A typed phone number as the server takes it, or null when it isn't one: a
 * country code, then 7 to 15 digits in all. Spaces, hyphens and brackets are
 * dropped.
 *
 * @example phoneNumberFrom('+44 7700 901234') // '+447700901234'
 * @example phoneNumberFrom('07700 901234') // null
 */
export function phoneNumberFrom(typed: string): string | null {
  const number = typed.replaceAll(/[\s()-]/g, '');
  return PHONE.test(number) ? number : null;
}

/** The name a session goes by: the one given at sign-in, or its browser's. */
export function sessionName(
  session: Pick<SessionResponseDto, 'deviceName' | 'userAgent'>,
): string {
  return session.deviceName ?? deviceName(session.userAgent);
}

/**
 * What a session's device is, by its user agent, for its icon.
 *
 * @example deviceKind('Mozilla/5.0 (Macintosh; …)') // 'laptop'
 */
export function deviceKind(userAgent: string): 'phone' | 'laptop' | 'desktop' {
  if (/iPhone|iPad|Android/.test(userAgent)) return 'phone';
  return /Mac OS X|Macintosh/.test(userAgent) ? 'laptop' : 'desktop';
}

/** @example signedOutElsewhere(2) // 'You were signed out on 2 other devices.' */
export function signedOutElsewhere(count: number): string {
  if (count === 0) return 'No other devices were signed in.';
  return `You were signed out on ${count === 1 ? '1 other device' : `${count} other devices`}.`;
}
