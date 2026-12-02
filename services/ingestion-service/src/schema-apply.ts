/**
 * @file The schema-object step, as a process rather than a boot hook.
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

import { Logger, Module } from '@nestjs/common';
import {
  ENV_VALIDATION_OPTIONS,
  ShutdownModule,
  ShutdownTrigger,
} from '@synapsedesk/nest-common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { envValidationSchema } from './common/configs/env.validation';
import { PrismaModule } from './modules/prisma/prisma.module';
import { DatabaseSeeder } from './modules/prisma/database.seeder';

@Module({
  imports: [
    // Closes the stores on `app.close()`, as in the service.
    ShutdownModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envValidationSchema,
      validationOptions: ENV_VALIDATION_OPTIONS,
    }),
    PrismaModule,
  ],
  providers: [ShutdownTrigger],
})
class SchemaApplyModule {}

async function main(): Promise<void> {
  const logger = new Logger('schema-apply');

  // Creating the context fires `DatabaseSeeder.onApplicationBootstrap`, which
  // ASSERTS the schema is there. That is deliberate rather than tolerated: in
  // the init container it runs immediately after `migrate deploy` and is the
  // cheapest possible check that the migration did what it said.
  const context = await NestFactory.createApplicationContext(SchemaApplyModule);

  try {
    await context.get(DatabaseSeeder).applySchemaObjects();
    logger.log('Schema objects applied');
  } finally {
    await context.close();
  }
}

// A non-zero exit is the whole contract: an init container that fails keeps its
// pod out of the endpoint list, and `db:apply` chains this with `&&`.
main().catch((error: unknown) => {
  new Logger('schema-apply').error(
    `Failed to apply schema objects: ${(error as Error).message}`,
    (error as Error).stack,
  );
  process.exit(1);
});
