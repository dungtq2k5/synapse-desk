import { Module } from '@nestjs/common';
import {
  ENV_VALIDATION_OPTIONS,
  JetStreamModule,
  ShutdownModule,
  ShutdownTrigger,
} from '@synapsedesk/nest-common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from './modules/auth/auth.module';
import { PrismaModule } from './modules/prisma/prisma.module';
import { envValidationSchema } from './common/configs/env.validation';
import { UsersModule } from './modules/users/users.module';
import { OtpModule } from './modules/otp/otp.module';
import { InvitationsModule } from './modules/invitations/invitations.module';
import { DepartmentsModule } from './modules/departments/departments.module';
import { SchedulerModule } from './modules/scheduler/scheduler.module';
import { SessionsModule } from './modules/sessions/sessions.module';
import { OrganizationsModule } from './modules/organizations/organizations.module';
import { PlatformModule } from './modules/platform/platform.module';
import { BillingModule } from './modules/billing/billing.module';
import { OpsModule } from './modules/ops/ops.module';

@Module({
  imports: [
    // The shutdown order, one owner (`ShutdownCoordinator`).
    ShutdownModule,
    ConfigModule.forRoot({
      isGlobal: true, // Makes ConfigService available without re-importing
      validationSchema: envValidationSchema,
      validationOptions: ENV_VALIDATION_OPTIONS,
    }),
    JetStreamModule,
    PrismaModule,
    AuthModule,
    UsersModule,
    OtpModule,
    InvitationsModule,
    DepartmentsModule,
    SessionsModule,
    SchedulerModule,
    OrganizationsModule,
    PlatformModule,
    BillingModule,
    OpsModule,
  ],
  // Starts the shutdown from the first hook Nest calls: AppModule's own.
  providers: [ShutdownTrigger],
})
export class AppModule {}
