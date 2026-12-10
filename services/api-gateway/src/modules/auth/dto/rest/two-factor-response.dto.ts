/** What the two-factor routes return. */

import { UserResponseDto } from '../../../users/dto/rest/user-response.dto';

/**
 * The 2FA-challenge half of a login response.
 *
 * The short-lived 2FA token travels as a cookie, so this body exists only to
 * tell the SPA which screen to render next. A login answers either this or
 * `LoginResponseDto` — the union is expressible at the REST edge, where gRPC
 * carries one `LoginResponse` discriminated by `requires_two_factor`.
 */
export class TwoFactorRequiredResponseDto {
  readonly requiresTwoFactor!: true;

  /**
   * True when two-step is REQUIRED and this account has not enrolled: its
   * organization requires it, or the account is a Super Admin (who always
   * must, and whose device is never remembered).
   *
   * The client must branch on it: `false` means prompt for a code, `true` means
   * open the enrollment screen and call `POST /auth/2fa/setup` — which accepts
   * the challenge cookie precisely for this case. Showing a code box here would
   * ask for a code that does not exist yet, which is how a tenant-wide
   * `enforce_two_factor` becomes a tenant-wide lockout.
   */
  readonly requiresTwoFactorSetup!: boolean;

  /**
   * Whether "remember this device" can skip the next code: false for a Super
   * Admin, who is asked every time, so the page hides the option.
   */
  readonly canRememberDevice!: boolean;
}

export class GenerateTwoFactorResponseDto {
  readonly otpauthUri!: string;
  readonly qrCodeDataUrl!: string;
}

export class BackupCodesResponseDto {
  /** Shown once. Only hashes are stored. */
  readonly backupCodes!: string[];
}

/**
 * What enabling two-step answers: the backup codes, shown once, and the user it
 * signed in when it was enabled through the sign-in challenge (the session
 * cookies are set with it).
 */
export class TwoFactorEnabledResponseDto {
  /** Shown once. Only hashes are stored. */
  readonly backupCodes!: string[];
  /** `null` when enabled from a session: nobody new is signed in. */
  readonly user!: UserResponseDto | null;
}

export class BackupCodesStatusResponseDto {
  readonly remaining!: number;
  readonly used!: number;
  readonly expiresAt!: Date | null;
}

/** Same shape as a successful login, plus an optional low-codes warning. */
export class TwoFactorAuthenticatedResponseDto {
  readonly user!: UserResponseDto;

  readonly warning!: string | null;
}
