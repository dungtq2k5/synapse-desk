import { OrgStatus } from '@synapsedesk/contracts';
import { retryAfterOf, serverMessage, statusOf } from './failure';
import type {
  LoginResponseDto,
  TenantOptionResponseDto,
  TenantSelectionResponseDto,
  TwoFactorRequiredResponseDto,
} from '@synapsedesk/api-client';

/** What a sign-in leg answered, as the step the user takes next. */
export type SignInStep =
  | { kind: 'signed-in' }
  | { kind: 'code'; canRememberDevice: boolean }
  | { kind: 'setup'; superAdmin: boolean }
  | { kind: 'tenant'; tenants: TenantOptionResponseDto[] };

/**
 * Reads `POST /auth/login` (or `/auth/login/tenant`): signed in, a two-step
 * code, two-step setup (the organization requires it, or it's a Super Admin,
 * and this account has none), or a choice of organization. Only a Super
 * Admin's challenge can't remember the device, which is how setup knows to
 * use their wording.
 *
 * @example signInStep({ requiresTwoFactor: true, requiresTwoFactorSetup: false, canRememberDevice: true }) // { kind: 'code', canRememberDevice: true }
 */
export function signInStep(
  answer:
    | LoginResponseDto
    | TwoFactorRequiredResponseDto
    | TenantSelectionResponseDto,
): SignInStep {
  if ('requiresTenantSelection' in answer && answer.requiresTenantSelection) {
    return { kind: 'tenant', tenants: answer.tenants };
  }
  const canRememberDevice =
    'canRememberDevice' in answer ? answer.canRememberDevice : true;
  if ('requiresTwoFactorSetup' in answer && answer.requiresTwoFactorSetup) {
    return { kind: 'setup', superAdmin: !canRememberDevice };
  }
  if ('requiresTwoFactor' in answer && answer.requiresTwoFactor) {
    return { kind: 'code', canRememberDevice };
  }
  return { kind: 'signed-in' };
}

/** A plausible email address: what the field checks before sending. */
export const EMAIL = /^[^\s@"]+@[^\s@."]+(?:\.[^\s@."]+)+$/;

/** Why a sign-in was refused, as the form shows it. */
export type SignInFailure =
  | { kind: 'credentials' }
  | { kind: 'throttled'; seconds: number | null }
  | { kind: 'frozen' }
  | { kind: 'other'; message: string };

/**
 * Reads a refused `POST /auth/login` from its status and its data, never its
 * sentence. `frozen` is the organization's, whatever froze it.
 *
 * @example signInFailure(new ApiError(429, null, 30)) // { kind: 'throttled', seconds: 30 }
 */
export function signInFailure(error: unknown): SignInFailure {
  const status = statusOf(error);
  if (status === 401) return { kind: 'credentials' };
  if (status === 429) {
    return { kind: 'throttled', seconds: retryAfterOf(error) };
  }
  const { organizationStatus } = (error ?? {}) as {
    organizationStatus?: unknown;
  };
  if (organizationStatus === OrgStatus.FROZEN) return { kind: 'frozen' };
  return { kind: 'other', message: serverMessage(error) };
}

/**
 * The minutes a `Retry-After` of this many seconds reads as, at least 1.
 *
 * @example minutesFrom(61) // 2
 */
export function minutesFrom(seconds: number): number {
  return Math.max(1, Math.ceil(seconds / 60));
}

/**
 * The secret in an `otpauth://` URI, in groups of four for typing. Read with a
 * pattern rather than `URL`, which Hermes doesn't parse fully.
 *
 * @example manualKey('otpauth://totp/SynapseDesk:a?secret=JBSWY3DPEHPK3PXP') // 'JBSW Y3DP EHPK 3PXP'
 */
export function manualKey(otpauthUri: string): string {
  const secret = /[?&]secret=([^&#]*)/.exec(otpauthUri)?.[1] ?? '';
  return (
    decodeURIComponent(secret)
      .match(/.{1,4}/g)
      ?.join(' ') ?? ''
  );
}

/**
 * The label a session shows for a user agent, e.g. "Chrome on macOS". A label
 * only: the server never trusts it.
 *
 * @example deviceName('Mozilla/5.0 (Macintosh; …) Chrome/141.0 Safari/537.36') // 'Chrome on macOS'
 * @example deviceName('SynapseDesk app (Android 16; Pixel 8)') // 'SynapseDesk app on Android'
 * @example deviceName('curl/8') // 'Browser'
 */
export function deviceName(userAgent: string): string {
  const browser = first(BROWSERS, userAgent) ?? 'Browser';
  const system = first(SYSTEMS, userAgent);
  return system ? `${browser} on ${system}` : browser;
}

// Order matters: Edge's agent also says Chrome, and Chrome's says Safari.
const BROWSERS: [RegExp, string][] = [
  [/^SynapseDesk app\b/, 'SynapseDesk app'],
  [/Edg\//, 'Edge'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPad/, 'iOS'],
  [/Android/, 'Android'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
];

function first(table: [RegExp, string][], text: string): string | null {
  return table.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}
