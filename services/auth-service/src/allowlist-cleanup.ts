/**
 * @file `npm run allowlists:clean`: takes off every tenant's allowlist the
 * domains it hasn't proved it owns, once, for the lists written before the
 * proof rule (`AllowlistCleanup`).
 *
 * **Dry-run unless `--apply`.** The allowlist decides who joins a tenant at
 * sign-up, so an accidental run must change nothing:
 *
 *   npm run allowlists:clean          # list what it WOULD drop, per organization
 *   npm run allowlists:clean:apply    # drop it, one audit row per organization
 *
 * Reads auth-service's `.env`, as the service does. Needs the database and
 * NATS (the audit rows go through JetStream).
 */
import { Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import {
  ENV_VALIDATION_OPTIONS,
  JetStreamModule,
  ShutdownModule,
  ShutdownTrigger,
} from '@synapsedesk/nest-common';
import { envValidationSchema } from './common/configs/env.validation';
import { AuditModule } from './modules/audit/audit.module';
import { AllowlistCleanup } from './modules/organizations/allowlist-cleanup.service';
import { PrismaModule } from './modules/prisma/prisma.module';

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
    JetStreamModule,
    AuditModule,
  ],
  providers: [AllowlistCleanup, ShutdownTrigger],
})
class AllowlistCleanupModule {}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const logger = new Logger('allowlist-cleanup');
  const context = await NestFactory.createApplicationContext(
    AllowlistCleanupModule,
  );
  try {
    const drops = await context.get(AllowlistCleanup).run(apply);
    for (const { slug, organizationId, kept, dropped } of drops) {
      logger.log(
        `${apply ? 'Dropped' : 'Would drop'} ${dropped.join(', ')} from ${slug} (${organizationId}); keeps ${kept.length > 0 ? kept.join(', ') : 'none'}`,
      );
    }
    logger.log(
      `${drops.length} organization(s) ${apply ? 'cleaned' : 'to clean'}${apply || drops.length === 0 ? '' : '; run with --apply to write'}`,
    );
  } finally {
    await context.close();
  }
}

main().catch((error: unknown) => {
  new Logger('allowlist-cleanup').error(error);
  process.exitCode = 1;
});
