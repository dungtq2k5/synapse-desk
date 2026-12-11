import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, IsUUID, MaxLength } from 'class-validator';
import { MAX_DEVICE_NAME_LENGTH } from '../../../../common/config/dto.config';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';
import { PublishedEmail } from '../../../../common/decorators/published-validators.decorator';

export class LoginDto {
  @PublishedEmail()
  readonly email!: string;

  @IsNotEmpty()
  @IsString()
  // `@IsNotEmpty` has no OpenAPI spelling of its own, so without this the
  // document says `{"type": "string"}` and a generated client accepts `""`
  // — a 400 here and a pass elsewhere. `minLength: 1` is the document's way
  // to say it, and it generates `@Size(min = 1)`, which (unlike `@NotBlank`)
  // accepts `"   "` exactly as `@IsNotEmpty` does.
  @ApiProperty({ minLength: 1 })
  readonly password!: string;

  /**
   * Display label for the "your active sessions" screen ("Chrome on macOS").
   *
   * Its destination is `device_sessions.device_name`, written when the session
   * row is created — which is why it looks unused in `login()`. Being
   * client-supplied, it must never influence a security decision: device trust
   * is proven with the separate `deviceToken` cookie, a secret the server
   * issued.
   *
   * `@MaxLength(100)` mirrors `device_sessions.device_name VarChar(100)`;
   * without it an oversized value is a Postgres error on insert rather than a
   * 400 at the edge.
   *
   * Optional rather than nullable: absent means "the client did not label this
   * device", which is what the proto's `optional string` expects.
   *
   * **There is deliberately no `ipAddress` field.** A body field is whatever
   * the client says it is, so accepting one would let an attacker post
   * `{"ipAddress": "10.0.0.1"}` to poison the audit trail and evade IP-based
   * lockout. The gateway derives it from the transport.
   */
  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_DEVICE_NAME_LENGTH)
  readonly deviceName?: string;
}

/**
 * Second leg of a multi-tenant login.
 *
 * `organizationId` is accepted from the body here, which looks like it breaks
 * the "never trust the client for tenancy" rule — it does not. auth-service
 * only honors it when it appears in the tenant-selection token's verified set,
 * so it selects among already-proven options rather than asserting one.
 */
export class LoginWithTenantDto {
  @IsUUID()
  readonly organizationId!: string;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_DEVICE_NAME_LENGTH)
  readonly deviceName?: string;
}
