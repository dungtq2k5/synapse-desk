import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClientsModule } from '@nestjs/microservices';
import { createNatsTransport, NATS_CLIENT } from '@synapsedesk/nest-common';
import { PrismaModule } from '../prisma/prisma.module';
import { LimitAlertsModule } from '../limit-alerts/limit-alerts.module';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SessionsModule } from '../sessions/sessions.module';
import { OrganizationsService } from './organizations.service';
import { AllowlistCleanup } from './allowlist-cleanup.service';
import { OrganizationsGrpcController } from './organizations-grpc.controller';
import { OrganizationStatusPublisher } from './organization-status.publisher';

/**
 * Exports OrganizationsService because it owns `seatsInUse` — the ONE
 * definition of "seats used", consumed by user creation and by both invitation
 * paths. It lived in two services before, which is exactly how an invite gets
 * rejected by a counter the usage page says has room.
 *
 * Imports SessionsModule because requesting offboarding must cut off access
 * immediately rather than whenever each access token expires.
 */
@Module({
  imports: [
    PrismaModule,
    AuditModule,
    NotificationsModule,
    SessionsModule,
    LimitAlertsModule,
    // `organization.status_changed`, for every status writer: this module's,
    // the platform's and billing's, which all import it.
    ClientsModule.registerAsync([
      {
        name: NATS_CLIENT,
        useFactory: (configService: ConfigService) =>
          createNatsTransport(configService),
        inject: [ConfigService],
      },
    ]),
  ],
  controllers: [OrganizationsGrpcController],
  providers: [
    OrganizationsService,
    OrganizationStatusPublisher,
    AllowlistCleanup,
  ],
  exports: [OrganizationsService, OrganizationStatusPublisher],
})
export class OrganizationsModule {}
