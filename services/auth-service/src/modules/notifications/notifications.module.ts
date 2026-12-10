import { Module } from '@nestjs/common';
import { NotificationPublisher } from './notification-publisher.service';

@Module({
  providers: [NotificationPublisher],
  exports: [NotificationPublisher],
})
export class NotificationsModule {}
