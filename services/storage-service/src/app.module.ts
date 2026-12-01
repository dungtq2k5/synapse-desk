import { Module } from '@nestjs/common';
import {
  ENV_VALIDATION_OPTIONS,
  ShutdownModule,
  ShutdownTrigger,
} from '@synapsedesk/nest-common';
import { ConfigModule } from '@nestjs/config';
import { envValidationSchema } from './common/configs/env.validation';
import { FirebaseStorageModule } from './modules/firebase/firebase-storage.module';
import { StorageModule } from './modules/storage/storage.module';
import { DeleteConsumerModule } from './modules/delete-consumer/delete-consumer.module';
import { OpsModule } from './modules/ops/ops.module';

/**
 * No PrismaModule. `storage-service` has no database at all — its only state is
 * a few-minutes-lived PendingUpload in Redis, whose TTL is its own cleanup.
 */
@Module({
  imports: [
    // The shutdown order, one owner (`ShutdownCoordinator`).
    ShutdownModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envValidationSchema,
      validationOptions: ENV_VALIDATION_OPTIONS,
    }),
    FirebaseStorageModule,
    StorageModule,
    DeleteConsumerModule,
    OpsModule,
  ],
  // Starts the shutdown from the first hook Nest calls: AppModule's own.
  providers: [ShutdownTrigger],
})
export class AppModule {}
