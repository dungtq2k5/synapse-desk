import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  MAX_BULK_NOTIFICATION_IDS,
  MAX_DEVICE_NAME_LENGTH,
  MAX_DEVICE_TOKEN_LENGTH,
  MAX_FEED_CURSOR_LENGTH,
  NOTIFICATION_FEED_LIMIT,
} from '../../../../common/config/dto.config';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import {
  DevicePlatform,
  DigestMode,
  NOTIFICATION_TYPE_VALUES,
  NotificationResourceType,
  PREFERENCE_CHANNELS,
  PREFERENCE_WILDCARD_TYPE,
  type NotificationType,
  type PreferenceType,
} from '@synapsedesk/contracts';
import { ToBoolean } from '../../../../common/decorators/to-boolean.decorator';
import { PublishedDateTime } from '../../../../common/decorators/published-validators.decorator';
import { OptionalNonNull } from '../../../../common/decorators/optional.decorator';

/**
 * The feed query — CURSOR-paginated, so no `page`.
 *
 * Deliberately not extending `SearchPaginationDto`: that carries `page` and
 * `sortBy`, and offering either here would be an API that cannot keep its word.
 * The feed is always newest-first, and a page number over a list that grows at
 * the head shifts rows under the reader.
 */
export class ListNotificationsQueryDto {
  @OptionalNonNull()
  @IsIn(NOTIFICATION_TYPE_VALUES)
  readonly type?: NotificationType;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly unreadOnly: boolean = false;

  @OptionalNonNull()
  @IsBoolean()
  @ToBoolean()
  @ApiPropertyOptional()
  readonly includeArchived: boolean = false;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_FEED_CURSOR_LENGTH)
  readonly cursor?: string;

  @OptionalNonNull()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(NOTIFICATION_FEED_LIMIT.MAX)
  @ApiPropertyOptional()
  readonly limit: number = NOTIFICATION_FEED_LIMIT.DEFAULT;
}

/**
 * Bulk read — `{ ids }`, `{ resourceType, resourceId }` OR `{ all, before }`.
 *
 * All optional at this layer; the service refuses anything but exactly one
 * form, because "one of these shapes" is not something class-validator
 * expresses without a custom validator that would be harder to read than the
 * check it replaces.
 */
export class MarkManyReadDto {
  @OptionalNonNull()
  @IsArray()
  @ArrayMaxSize(MAX_BULK_NOTIFICATION_IDS)
  @IsUUID('4', { each: true })
  @ApiPropertyOptional()
  readonly ids: string[] = [];

  @OptionalNonNull()
  @IsIn(Object.values(NotificationResourceType))
  readonly resourceType?: NotificationResourceType;

  @OptionalNonNull()
  @IsUUID('4')
  readonly resourceId?: string;

  /** Every unread, non-archived notification that arrived up to `before`. */
  @OptionalNonNull()
  @IsBoolean()
  readonly all?: boolean;

  /**
   * The `countedAt` of the unread count the person saw, sent back unchanged.
   * Required with `all`; one that arrived later stays unread.
   */
  @OptionalNonNull()
  @PublishedDateTime()
  readonly before?: string;
}

export class UpdatePreferenceDto {
  /** A known type, or `'*'` for the catch-all that turns a channel off wholesale. */
  @IsIn([PREFERENCE_WILDCARD_TYPE, ...NOTIFICATION_TYPE_VALUES])
  readonly type!: PreferenceType;

  // `WEBHOOK` is absent because it is not a USER channel, and permanently so:
  // the endpoint belongs to the organization, so a per-user preference over it
  // would either do nothing or silently break the whole tenant's integration.
  // The durable statement lives on `PREFERENCE_CHANNELS` itself.
  @IsIn(PREFERENCE_CHANNELS)
  readonly channel!: (typeof PREFERENCE_CHANNELS)[number];

  // No `@ToBoolean()`: this arrives in a JSON BODY, where `true` is already a
  // boolean, whereas the query DTOs above parse strings.
  //
  // The reason used to be that coercing would turn `"false"` into `true` — that
  // was a description of `@Type(() => Boolean)`, and `@ToBoolean` never did it.
  // The decision stands on the narrower ground: a body field that is already
  // the right type needs no transform, and adding one would quietly accept the
  // STRING `"true"` on a route whose contract says boolean.
  @OptionalNonNull()
  @IsBoolean()
  readonly isEnabled?: boolean;

  @OptionalNonNull()
  @IsIn(Object.values(DigestMode))
  readonly digest?: DigestMode;
}

/**
 * Registering one device. Upserted on `token` — see the service.
 *
 * `MaxLength(512)` matches the column, which is sized for FCM's tokens; a
 * longer one is a client bug rather than a value to truncate.
 */
export class RegisterDeviceDto {
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_DEVICE_TOKEN_LENGTH)
  token!: string;

  @IsEnum(DevicePlatform)
  platform!: DevicePlatform;

  @OptionalNonNull()
  @IsString()
  @MaxLength(MAX_DEVICE_NAME_LENGTH)
  deviceName?: string;
}
