import type { ConfigModuleOptions } from '@nestjs/config';

/**
 * How every service checks its environment against its Joi schema, passed as
 * `ConfigModule.forRoot`'s `validationOptions`.
 *
 * - `allowUnknown`: a variable the schema doesn't declare passes (the process
 *   environment always holds plenty of them);
 * - `abortEarly: false`: a boot that fails names every bad variable, not
 *   only the first.
 *
 * Both are `@nestjs/config`'s own defaults for a Joi schema; stated here so a
 * change of default can't change what a failed boot reports.
 *
 * @example ConfigModule.forRoot({ validationSchema, validationOptions: ENV_VALIDATION_OPTIONS })
 */
export const ENV_VALIDATION_OPTIONS = {
  libraryOptions: { allowUnknown: true, abortEarly: false },
} satisfies ConfigModuleOptions['validationOptions'];
