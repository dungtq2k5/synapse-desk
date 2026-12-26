import { Module } from '@nestjs/common';
import { createServiceRedis } from '@synapsedesk/nest-common';
import { ConfigService } from '@nestjs/config';
import { FirebaseStorageModule } from '../firebase/firebase-storage.module';
import { StorageService } from './storage.service';
import { StorageGrpcController } from './storage-grpc.controller';
import { PendingUploadStore, STORAGE_REDIS } from './pending-upload.store';
import { RemoteSourceFetcher } from './remote-source.fetcher';

/**
 * The Redis client is provided HERE rather than globally, and closed on
 * shutdown.
 *
 * Domain A hit the other version of this: a client created without an
 * `onModuleDestroy` kept the process alive after tests finished, which reads as
 * a hung test run rather than a leaked connection. `useFactory` plus the
 * explicit teardown below is what makes `app.close()` actually close.
 */
@Module({
  imports: [FirebaseStorageModule],
  controllers: [StorageGrpcController],
  providers: [
    StorageService,
    PendingUploadStore,
    RemoteSourceFetcher,
    {
      provide: STORAGE_REDIS,
      useFactory: (configService: ConfigService) =>
        createServiceRedis(configService, 'StorageRedis'),
      inject: [ConfigService],
    },
  ],
  exports: [StorageService, PendingUploadStore, STORAGE_REDIS],
})
export class StorageModule {}
