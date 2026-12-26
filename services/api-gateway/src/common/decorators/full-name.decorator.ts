import {
  MAX_FULL_NAME_LENGTH,
  MIN_FULL_NAME_LENGTH,
} from '@synapsedesk/contracts';
import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { trimIfString } from '@synapsedesk/core';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { NoEmoji } from './no-emoji.decorator';

/**
 * A person's full name, wherever a request sets one: trimmed, 2 to 150
 * characters, no emoji. The upper bound is the column's (`users.full_name`).
 *
 * @example `@FullName() readonly fullName!: string;`
 */
export function FullName(): PropertyDecorator {
  return applyDecorators(
    IsString(),
    MinLength(MIN_FULL_NAME_LENGTH),
    MaxLength(MAX_FULL_NAME_LENGTH),
    NoEmoji({ message: 'A name can’t contain emoji' }) as PropertyDecorator,
    Transform(trimIfString),
    // Said here because the Swagger plugin reads bounds only off decorators
    // written on the property itself.
    ApiProperty({
      minLength: MIN_FULL_NAME_LENGTH,
      maxLength: MAX_FULL_NAME_LENGTH,
    }),
  );
}
