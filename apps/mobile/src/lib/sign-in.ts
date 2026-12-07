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
 * Reads `POST /auth/login` (or `/auth/login/tenant`), as the web does: signed
 * in, a two-step code, two-step setup (the organization requires it, or it's a
 * Super Admin, and this account has none), or a choice of organization. Only a
 * Super Admin's challenge can't remember the device, which is how setup knows
 * to use their wording.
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
export const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/**
 * The minutes a `Retry-After` of this many seconds reads as, at least 1.
 *
 * @example minutesFrom(61) // 2
 */
export function minutesFrom(seconds: number): number {
  return Math.max(1, Math.ceil(seconds / 60));
}

/**
 * The secret in an `otpauth://` URI, in groups of four for typing.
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
