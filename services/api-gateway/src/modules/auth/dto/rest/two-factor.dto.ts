import { TOTP_CODE_LENGTH } from '@synapsedesk/contracts';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MAX_DEVICE_NAME_LENGTH } from '../../../../common/config/dto.config';
import {
  IsBoolean,
  IsNotEmpty,
  IsString,
  Length,
  MaxLength,
} from 'class-validator';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';

export class ActivateTwoFactorDto {
  @IsString()
  @Length(TOTP_CODE_LENGTH, TOTP_CODE_LENGTH)
  readonly code!: string;

  /**
   * The session's device label, used only when enabling through the sign-in
   * challenge signs the caller in.
   */
  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_DEVICE_NAME_LENGTH)
  readonly deviceName?: string;
}

/**
 * Exactly one of `code` / `backupCode` is used; the service rejects a request
 * carrying neither. Both are optional here because either is a valid way to
 * clear the challenge.
 */
export class AuthenticateTwoFactorDto {
  @OptionalNonNull()
  @IsString()
  @Length(TOTP_CODE_LENGTH, TOTP_CODE_LENGTH)
  readonly code?: string;

  @OptionalNonNull()
  @IsString()
  @IsNotEmpty()
  // Length is deliberately NOT checked here. It would be safe to (a code's
  // length is not a secret), but `BACKUP_CODE_LENGTH` lives in auth-service and
  // a second copy in the gateway is one that silently stops matching when the
  // generator changes. auth-service compares the hash, which is the real check.
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiPropertyOptional({ minLength: 1 })
  readonly backupCode?: string;

  /** Skip the code on this device for a while. Ignored for a Super Admin. */
  @OptionalNonNull()
  @IsBoolean()
  @ApiPropertyOptional()
  readonly rememberDevice: boolean = false;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_DEVICE_NAME_LENGTH)
  readonly deviceName?: string;
}

export class DisableTwoFactorDto {
  @IsString()
  @Length(TOTP_CODE_LENGTH, TOTP_CODE_LENGTH)
  readonly code!: string;

  @IsString()
  @IsNotEmpty()
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly password!: string;
}

export class RegenerateBackupCodesDto {
  @IsString()
  @IsNotEmpty()
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly password!: string;
}
