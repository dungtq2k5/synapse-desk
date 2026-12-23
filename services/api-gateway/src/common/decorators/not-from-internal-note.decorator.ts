import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';

/**
 * Refuses `true` beside `isInternalNote: true`: the assistant's answer is
 * posted where the customer reads it, so a note can't ask for one.
 *
 * Goes on `invokeAi`, in every DTO that also has `isInternalNote`.
 */
export function NotFromInternalNote(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'notFromInternalNote',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown, args: ValidationArguments): boolean {
          const { isInternalNote } = args.object as {
            isInternalNote?: unknown;
          };
          return !(value === true && isInternalNote === true);
        },
        defaultMessage: () => "An internal note can't ask the assistant",
      },
    });
  };
}
