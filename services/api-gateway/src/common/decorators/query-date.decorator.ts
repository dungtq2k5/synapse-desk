import { applyDecorators } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsDate } from 'class-validator';

/**
 * A day or a moment from a query string, as a `Date`. Anything that isn't one
 * is refused, never passed on as an Invalid Date.
 */
export function QueryDate(): PropertyDecorator {
  return applyDecorators(
    Type(() => Date),
    IsDate({ message: '$property must be a date or a date-time' }),
  );
}
