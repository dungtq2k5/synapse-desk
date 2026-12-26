/**
 * @file Enumerations and bounds owned by the auth flows — invitation lifecycle,
 * OTP purpose, the profile's gender field and what a profile picture may be.
 *
 * Each mirrors a `VarChar` column rather than a Postgres enum, per
 * `development-conventions.md §7.3`.
 */

import type { MimeType } from './mime.config';

export enum Gender {
  UNSPECIFIED = 'UNSPECIFIED',
  MALE = 'MALE',
  FEMALE = 'FEMALE',
  OTHER = 'OTHER',
}

/** Mirrors the `invitation_status` Postgres enum. */
export enum InvitationStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  REVOKED = 'REVOKED',
  EXPIRED = 'EXPIRED',
}

/** Why an address in a batch of invitations is refused, where a screen says more than the reason. */
export enum InvitationRefusalCode {
  ALREADY_PENDING = 'ALREADY_PENDING',
  ALREADY_HAS_ACCOUNT = 'ALREADY_HAS_ACCOUNT',
  NO_SEATS = 'NO_SEATS',
}

export enum OtpPurpose {
  EMAIL_VERIFICATION = 'EMAIL_VERIFICATION',
  PHONE_VERIFICATION = 'PHONE_VERIFICATION',
}
export const OTP_PURPOSES = Object.values(OtpPurpose);

/**
 * The rule every password a person sets must meet: at least 8 characters, with
 * a lowercase letter, an uppercase letter, a digit and a symbol.
 *
 * The first five keys are validator.js's `isStrongPassword` options, so
 * `@IsStrongPassword(PASSWORD_POLICY)` applies it as is. `symbols` is the set
 * validator.js counts as a symbol, written out for the readers that do not run
 * validator.js (Java's `@StrongPassword`, the web's checklist); validator.js
 * takes no such option, and `password-policy.spec.ts` holds the two equal.
 * A `€` is not a symbol.
 *
 * Routes that only check a password (sign-in) do not apply it, so a password
 * set before the rule keeps working.
 *
 * @example isStrongPassword('Aa1!aaaa', PASSWORD_POLICY) // true
 */
export const PASSWORD_POLICY = {
  minLength: 8,
  minLowercase: 1,
  minUppercase: 1,
  minNumbers: 1,
  minSymbols: 1,
  symbols: '-#!$@£%^&*()_+|~=`{}[]:";\'<>?,./\\ ',
} as const;

/**
 * Shortest `SUPER_ADMIN_PASSWORD` auth-service boots with. The platform's
 * highest-privilege account meets `PASSWORD_POLICY` and this longer minimum.
 */
export const SUPER_ADMIN_PASSWORD_MIN_LENGTH = 12;

/**
 * What may be stored as a user AVATAR.
 *
 * **The single definition.** `PURPOSE_POLICY[AVATAR]` in storage-service imports
 * this rather than restating it, so the gateway's check and storage's check read
 * one list — two layers, one vocabulary.
 *
 * **No SVG**, and it is the one exclusion worth naming: an SVG is a document
 * that can carry script, so it is the single image type that behaves like an
 * executable when served.
 */
export const AVATAR_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const satisfies readonly MimeType[];
export type AvatarMimeType = (typeof AVATAR_MIME_TYPES)[number];

/** Whether a file's type is one an avatar may have. */
export function isAvatarMimeType(type: string): type is AvatarMimeType {
  return AVATAR_MIME_TYPES.some((allowed) => allowed === type);
}

/**
 * The largest an avatar may be.
 *
 * **The single definition**, beside {@link AVATAR_MIME_TYPES} for the same
 * reason: the gateway's presign DTO bounds it with `@Max` before a network hop,
 * and `PURPOSE_POLICY[AVATAR]` bounds the object itself. Two layers, one number.
 */
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

/**
 * The most accounts with a password one address may have, across tenants.
 *
 * Sign-in compares the password against every such account and doesn't stop
 * at the first match (stopping early would make the time say whether it
 * matched), so a sign-in costs one bcrypt comparison per account. At 12 rounds
 * one costs about 0.36 s on a loaded machine, so 5 bounds a sign-in at 1.8 s
 * alone, leaving room for queuing on bcrypt's four threads under the gateway's
 * 5 s deadline; 10 would leave none.
 *
 * Refused at registration and at invitation acceptance, the two ways an
 * account gets a password at birth.
 */
export const MAX_PASSWORD_ACCOUNTS_PER_ADDRESS = 5;

/**
 * The most accounts one browser remembers at once ("Remember this device").
 *
 * Each remembered account has its own device token, minted for it alone, and
 * the browser's `sd_device_token` cookie holds a list of them, newest last. A
 * token is never shared between accounts: a shared secret would let someone
 * who plants their own token in another person's browser skip that person's
 * code. Past the cap the gateway drops the oldest, so the cookie stays small
 * (five 43-character tokens) and a sign-in matches at most this many hashes.
 * Five covers a household or a shared desk; more than that is a kiosk, which
 * shouldn't remember anyone.
 */
export const MAX_REMEMBERED_ACCOUNTS_PER_BROWSER = 5;

/**
 * How long after a refresh token is rotated a second presentation of it is
 * answered with the same successor, while that successor is unused: the
 * retry of a refresh whose answer was lost, or a second tab racing the
 * first. Past it, or once the successor is used, the token is a replay.
 */
export const REFRESH_REANSWER_WINDOW_MS = 10_000;

/** The gateway's deadline for a refresh call to auth-service. */
export const REFRESH_DEADLINE_MS = 5_000;

/** How long a client waits before retrying a refresh that got no answer. */
export const REFRESH_RETRY_DELAY_MS = 1_000;

/**
 * What auth-service says when a refresh token is a replay; the gateway counts
 * a refusal with this message apart from any other, so it is written once.
 */
export const REFRESH_REPLAYED_MESSAGE = 'Refresh token has already been used';
