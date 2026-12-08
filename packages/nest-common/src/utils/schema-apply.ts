/**
 * @file The schema-object step, as a process rather than a boot hook.
 *
 * Each service's `src/schema-apply.ts` calls {@link runSchemaApply} with its own
 * env schema, Prisma module and seeder.
 *
 * **Where the objects Prisma cannot express get created**, as the last of the
 * schema step's three commands (`database-check`, `prisma migrate deploy`,
 * this). The step has two callers that run the same three:
 *
 *   - the `migrate` init container — production;
 *   - `npm run db:apply` (`db:apply:test` for `.env.test`) — development, CI
 *     and `db:reset`.
 *
 * **Why the boot hook was the wrong place**, measured: `CREATE INDEX` takes a
 * `ShareLock` on its table even when `IF NOT EXISTS` makes it a no-op, and that
 * lock QUEUES behind any open write transaction — 7.08 s behind an 8-second
 * writer — while every later writer stalls behind it. On the boot path that
 * wait sits in front of readiness, so a pod is slow to start *because of*
 * production write traffic and makes that traffic slower while it waits. In an
 * init container the same wait happens before the pod is in the endpoint list.
 *
 * The application context is created rather than a `PrismaClient` constructed
 * by hand, so the DDL runs through the same `DatabaseSeeder` the fixtures and
 * the boot hook use. ADR 0039: that block is the complete list, and a second
 * spelling of it here would be a second list.
 */

import { Logger, type DynamicModule, type Type } from '@nestjs/common';
import { ConfigModule, type ConfigModuleOptions } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { ENV_VALIDATION_OPTIONS } from '../configs/env-validation.config';
import { ShutdownModule, ShutdownTrigger } from '../shutdown/shutdown.module';
import { formatErrorMsg } from './format-error';

/** What a service's seeder exposes to this step. */
export type SchemaObjectsSeeder = { applySchemaObjects(): Promise<void> };

/**
 * Creates the service's context, applies its schema objects through its own
 * `DatabaseSeeder`, and exits non-zero on failure: an init container that fails
 * keeps its pod out of the endpoint list, and `db:apply` chains this with `&&`.
 *
 * Creating the context fires `DatabaseSeeder.onApplicationBootstrap`, which
 * ASSERTS the schema is there: in the init container it runs right after
 * `migrate deploy` and is the cheapest check that the migration did what it
 * said.
 *
 * @example runSchemaApply({ envValidationSchema, PrismaModule, DatabaseSeeder });
 */
export function runSchemaApply(service: {
  envValidationSchema: ConfigModuleOptions['validationSchema'];
  PrismaModule: Type;
  DatabaseSeeder: Type<SchemaObjectsSeeder>;
}): void {
  const logger = new Logger('schema-apply');

  const module: DynamicModule = {
    module: class SchemaApplyModule {},
    imports: [
      // Closes the stores on `app.close()`, as in the service.
      ShutdownModule,
      ConfigModule.forRoot({
        isGlobal: true,
        validationSchema: service.envValidationSchema,
        validationOptions: ENV_VALIDATION_OPTIONS,
      }),
      service.PrismaModule,
    ],
    providers: [ShutdownTrigger],
  };

  const main = async (): Promise<void> => {
    const context = await NestFactory.createApplicationContext(module);

    try {
      await context.get(service.DatabaseSeeder).applySchemaObjects();
      logger.log('Schema objects applied');
    } finally {
      await context.close();
    }
  };

  main().catch((error: unknown) => {
    logger.error(
      `Failed to apply schema objects: ${formatErrorMsg(error)}`,
      error instanceof Error ? error.stack : undefined,
    );
    process.exit(1);
  });
}
