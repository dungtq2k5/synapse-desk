// Populates process.env before the transport options are computed.
// ConfigModule re-reads and Joi-validates the same values during module init.
import 'dotenv/config';

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppModule } from './app.module';
import { createApp } from './create-app';

async function bootstrap() {
  const logger = new Logger(AppModule.name);
  const url = `${process.env.GRPC_HOST}:${process.env.GRPC_PORT}`;
  const app = await createApp();
  const configService = app.get(ConfigService);

  logger.log(
    `\u{1F4EE} [Notification Service] gRPC server listening on ${url}`,
  );
  logger.log(
    `\u{1F4EE} [Notification Service] NATS consumer connected to ${configService.getOrThrow<string>(
      'NATS_URL',
    )}`,
  );
}

bootstrap().catch((error) => {
  console.error(
    '[Notification Service] Failed to start the application: ',
    error,
  );
  process.exit(1);
});
