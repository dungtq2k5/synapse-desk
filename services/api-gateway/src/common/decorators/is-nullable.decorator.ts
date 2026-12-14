import { ValidateIf, ValidationOptions } from 'class-validator';

/**
 * Present, but allowed to be `null`.
 *
 * Validation skips only `null`, so the key stays required while its value may
 * be empty — "no text part" and "the field was forgotten" stay different facts.
 * A request field that may be omitted takes `@OptionalNonNull()` or
 * `@OptionalNullable()` instead.
 */
export function IsPresentButNullable(validationOptions?: ValidationOptions) {
  const condition = (
    _object: Record<string, unknown>,
    value: unknown,
  ): boolean => value !== null;

  return ValidateIf(condition, validationOptions);
}
