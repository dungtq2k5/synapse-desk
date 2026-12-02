// Populates process.env before the transport options are computed.
// ConfigModule re-reads and Joi-validates the same values during module init.
import 'dotenv/config';

import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { createApp } from './create-app';

async function bootstrap() {
  const logger = new Logger(AppModule.name);
  const url = `${process.env.GRPC_HOST}:${process.env.GRPC_PORT}`;
  await createApp();
  logger.log(`🔐 [Auth Service] gRPC server listening on ${url}`);
}

bootstrap().catch((error) => {
  console.error('[Auth Service] Failed to start the application: ', error);
  process.exit(1);
});
