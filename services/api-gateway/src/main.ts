import { NestFactory, Reflector } from '@nestjs/core';
import { exitAfterShutdown } from '@synapsedesk/nest-common';
import { AppModule } from './app.module';
import { GatewayExpressAdapter } from './common/adapters/gateway-express.adapter';
import {
  apiBasePath,
  applyApiRouting,
  resolveGlobalPrefix,
} from './modules/health/ops-routes';
import { MetricsServer } from './modules/metrics/metrics.server';
import { assertRealtimeAttached } from './modules/realtime/realtime-attached';
import { setupSwagger } from './common/config/swagger.config';
import { SECURITY_HEADERS } from './common/config/security-headers.config';
import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import {
  CORS_ALLOWED_HEADERS,
  CORS_EXPOSED_HEADERS,
  CORS_METHODS,
  corsOrigins,
} from './common/config/cors.config';
import { AllHttpExceptionFilter } from './common/filters/all-http-exception.filter';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { NodeEnv } from '@synapsedesk/contracts';
import { RedisIoAdapter } from './common/adapters/redis-io.adapter';
import { VALIDATION_PIPE_OPTIONS } from './common/config/validation.config';
import { recordHttpMetrics } from './modules/metrics/http-metrics.middleware';
import { connectGatewayServers } from './modules/realtime/gateway-servers';

async function bootstrap() {
  const logger = new Logger(AppModule.name);

  // `rawBody: true` is NOT optional -- it is what makes the Stripe webhook
  // verifiable. Stripe signs the EXACT BYTES of the request, and the global JSON
  // parser deserializes and re-serializes them, so verification fails for every
  // event. `POST /webhooks/stripe` reads the buffered original from
  // `req.rawBody`.
  //
  // Buffered globally rather than mounted on the webhook path: a path-mounted
  // parser would have to know `GLOBAL_PREFIX`, so changing that would silently
  // stop it applying -- the same failure, arriving from an unrelated config
  // change. Locally it usually still works; in production every webhook 400s
  // and entitlements stop tracking while the app looks healthy.
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    new GatewayExpressAdapter(),
    { rawBody: true },
  );

  // One trusted proxy hop (the Ingress): Express reads `X-Forwarded-For` for
  // `req.protocol` and `req.hostname` by it. The client's IP comes from
  // `clientIp` (`common/utils/client-ip.ts`), which trusts the same one hop for
  // HTTP and sockets alike; change both together if another proxy is added.
  app.set('trust proxy', 1);
  // First, so it sees every request, refusals included.
  recordHttpMetrics(app);

  // **Security response headers, before anything that can answer a request.**
  // The policy is one object shared with `test/utils/bootstrap.ts` — a suite
  // that never applies it cannot guard it, which is the argument the CORS lines
  // there already make. See `security-headers.config.ts` for why the CSP is
  // written against the Swagger page and why it lives here rather than in the
  // Ingress. known-gaps #27.
  app.use(helmet(SECURITY_HEADERS));

  const configService = app.get(ConfigService);

  // SIGTERM runs `app.close()`, which runs the coordinator first.
  exitAfterShutdown(app);

  // The prefix, then the version — two mechanisms that render `/api/v1/…`.
  // `GLOBAL_PREFIX` never carries the version; the env schema refuses one that
  // does.
  const globalPrefix = resolveGlobalPrefix(
    configService.getOrThrow<string>('GLOBAL_PREFIX'),
  );
  applyApiRouting(app, globalPrefix);

  // Enable cookie parser (cookieParser is a factory — it must be invoked)
  app.use(cookieParser());

  // Enable CORS for all origins
  //
  // **Normalized once**, and the socket decorator reads the same helper — the
  // variable used to be split here and `Set`-ed there, which is how `CORS = *`
  // refused every browser request while allowing every socket handshake.
  //
  // `credentials: true` is required for the HttpOnly access-token cookie, and
  // it is also why `*` cannot work in a browser at all: the spec forbids
  // `Access-Control-Allow-Origin: *` on a credentialed request. `*` here is not
  // a permissive setting, it is an unusable one.
  app.enableCors({
    origin: corsOrigins(configService.getOrThrow<string>('CORS')),
    credentials: true,
    methods: CORS_METHODS,
    allowedHeaders: CORS_ALLOWED_HEADERS,
    exposedHeaders: CORS_EXPOSED_HEADERS,
  });

  const isProduction =
    configService.getOrThrow<NodeEnv>('NODE_ENV') === 'production';

  // Terminal error handler for HTTP and GraphQL alike. Without it every
  // downstream RpcException surfaces to the client as a generic 500.
  app.useGlobalFilters(new AllHttpExceptionFilter(isProduction));

  // Per-request timings outside production; errors always.
  app.useGlobalInterceptors(new LoggingInterceptor(isProduction));

  // Wraps successful responses in the same envelope AllHttpExceptionFilter uses
  // for failures, so `success` is the one field a client branches on.
  //
  // Registered AFTER LoggingInterceptor, which makes it the inner of the two:
  // Nest runs global interceptors in registration order on the way in and
  // unwinds in reverse, so the logger observes the handler's own duration
  // rather than the envelope-building around it.
  app.useGlobalInterceptors(new TransformInterceptor(app.get(Reflector)));

  // Add validation pipe for all routes
  app.useGlobalPipes(new ValidationPipe(VALIDATION_PIPE_OPTIONS));

  // Socket.IO over Redis pub/sub. Awaited BEFORE `useWebSocketAdapter`:
  // `createIOServer` runs synchronously the moment the first gateway
  // initializes and cannot wait for a connection that has not been made.
  // Attaching afterwards is a no-op -- "works locally, drops events in staging".
  const redisIoAdapter = new RedisIoAdapter(app, configService);
  await redisIoAdapter.connect();
  app.useWebSocketAdapter(redisIoAdapter);

  // A HYBRID app: HTTP for clients, plus a NATS consumer that relays
  // `ticket.*` events into WebSocket rooms. One-way by design -- a gateway
  // that PUBLISHED domain events would be a gateway with business logic.
  //
  // `startAllMicroservices` before `listen`, so a client connecting the instant
  // the port opens cannot find a socket layer with no event source behind it.
  // The NATS relay, and the listeners in the shutdown order.
  connectGatewayServers(app, configService);
  await app.startAllMicroservices();

  // `/docs` and `/docs-json`, when config allows. Before `listen`
  // so the routes exist the moment the port opens.
  setupSwagger(app, configService, logger);

  // The metrics listener, BEFORE the public one. A scraper that
  // finds the app serving traffic and the metrics port refused would report a
  // scrape failure for a process that is perfectly healthy.
  //
  // A separate listener rather than a route: it is what makes "not reachable
  // from the internet" a property of this process rather than of an Nginx
  // config living in another repository.
  await app.get(MetricsServer).listen();

  const port = configService.getOrThrow<number>('PORT');
  await app.listen(port);
  // Serving HTTP with no socket server would look healthy and relay nothing.
  assertRealtimeAttached(app);
  logger.log(
    `🌐 [API Gateway] running on http://localhost:${port}${apiBasePath(globalPrefix)}`,
  );
}

bootstrap().catch((error) => {
  console.error('[API Gateway] Failed to start the application: ', error);
  process.exit(1);
});
