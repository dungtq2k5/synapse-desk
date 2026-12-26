import { PHONE_NUMBER_MESSAGE } from '../../../../common/config/dto.config';
import { FullName } from '../../../../common/decorators/full-name.decorator';
import { IsEnum, IsPhoneNumber } from 'class-validator';
import { Gender } from '@synapsedesk/contracts';
import {
  OptionalNonNull,
  OptionalNullable,
} from '../../../../common/decorators/optional.decorator';
import { PublishedIsoDay } from '../../../../common/decorators/published-validators.decorator';

// Declared field by field: a request class never derives from a response class,
// which carries no validators (Conventions 12.1).
//
// `avatarUrl` is ABSENT on purpose, here and on `UpdateOwnProfileDto`: with
// `forbidNonWhitelisted`, sending it is a 400. The column is written only by
// `POST /users/me/avatar/confirm`, which proves the object was uploaded by this
// caller and deletes the one it replaces. Accepting a string here skips both.
/** The fields an administrator may change on another user. */
export class UpdateUserDto {
  @OptionalNonNull()
  @FullName()
  readonly fullName?: string;

  /**
   * Must be a valid phone number written with its international calling
   * code, for example +14155552671. `null` clears it.
   */
  @OptionalNullable()
  @IsPhoneNumber(undefined, { message: PHONE_NUMBER_MESSAGE })
  readonly phoneNumber?: string | null;

  @OptionalNullable()
  @IsEnum(Gender)
  readonly gender?: Gender | null;

  /** Date of birth as ISO `YYYY-MM-DD` — a calendar date, no time, no zone. */
  @OptionalNullable()
  @PublishedIsoDay()
  readonly dob?: string | null;
}

/**
 * Own profile (`PATCH /users/me`).
 *
 * Narrower than {@link UpdateUserDto} on purpose: `phoneNumber` is absent
 * because changing it goes through the OTP flow that already exists
 * (`otps.target` was designed for exactly this), and `email` /
 * `isEmailVerified` / `isLocked` / roles / departments are administrative.
 *
 * `forbidNonWhitelisted` turns an attempt at any of them into a 400
 * automatically — so keeping this class narrow IS the enforcement.
 */
export class UpdateOwnProfileDto {
  @OptionalNonNull()
  @FullName()
  readonly fullName?: string;

  @OptionalNullable()
  @IsEnum(Gender)
  readonly gender?: Gender | null;

  /** Date of birth as ISO `YYYY-MM-DD` — a calendar date, no time, no zone. */
  @OptionalNullable()
  @PublishedIsoDay()
  readonly dob?: string | null;
}
