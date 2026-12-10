/**
 * @file The schema-object step for this service: see `runSchemaApply`.
 */
import { runSchemaApply } from '@synapsedesk/nest-common';
import { envValidationSchema } from './common/configs/env.validation';
import { PrismaModule } from './modules/prisma/prisma.module';
import { DatabaseSeeder } from './modules/prisma/database.seeder';

runSchemaApply({ envValidationSchema, PrismaModule, DatabaseSeeder });
