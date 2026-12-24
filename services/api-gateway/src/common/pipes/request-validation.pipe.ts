import {
  type HttpException,
  Injectable,
  type ValidationError,
  ValidationPipe,
} from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../config/validation.config';
import { withDetails } from '../filters/client-safe-message';

/**
 * The global validation of a request. Its 400 names the refused fields as
 * `details.fields`, so the sentence can be written for a person.
 */
@Injectable()
export class RequestValidationPipe extends ValidationPipe {
  constructor() {
    super(VALIDATION_PIPE_OPTIONS);
  }

  override createExceptionFactory() {
    const refuse = super.createExceptionFactory();

    return (errors: ValidationError[] = []) =>
      withDetails(refuse(errors) as HttpException, {
        fields: refusedFields(errors),
      });
  }
}

/**
 * Each refused field once, a nested one by its path.
 *
 * @example refusedFields(errors) // ['title', 'attachments.0.fileName']
 */
export function refusedFields(
  errors: ValidationError[],
  parent = '',
): string[] {
  return errors.flatMap(({ property, constraints, children }) => {
    const path = parent + property;
    return [
      ...(constraints ? [path] : []),
      ...refusedFields(children ?? [], `${path}.`),
    ];
  });
}
