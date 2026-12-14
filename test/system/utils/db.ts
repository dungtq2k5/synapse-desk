/**
 * @file Reading a service's database directly, from outside it.
 *
 * **The far end of a boundary is a row**, and reading it is what makes step 6 an
 * assertion rather than a spy. The existing suites spy on publishers precisely
 * because they cannot observe the other end; this harness can, so it should.
 *
 * Read-only by intent: the journey drives every write through the API,
 * because a row this file inserted proves nothing about whether two services
 * agree. One row writes on purpose, `stored-enum.system-spec.ts`: a value no
 * API would store, which is the case it exists to show, and it puts the row
 * back.
 */

import { config } from 'dotenv';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient as AuthPrisma } from '../../../services/auth-service/src/generated/prisma/client';
import { PrismaClient as IngestionPrisma } from '../../../services/ingestion-service/src/generated/prisma/client';
import { PrismaClient as NotificationPrisma } from '../../../services/notification-service/src/generated/prisma/client';
import { PrismaClient as TicketPrisma } from '../../../services/ticket-service/src/generated/prisma/client';
import { REPO_ROOT } from './services';

/**
 * A service's own `DATABASE_URL`, from its own `.env`.
 *
 * **Read rather than re-declared.** A connection string repeated in a test
 * config is one that points at last month's database the first time somebody
 * changes a port, and the failure reads as "the row never appeared".
 */
function databaseUrl(service: string): string {
  const parsed = config({
    path: `${REPO_ROOT}/services/${service}/.env`,
    processEnv: {},
  });

  const url = parsed.parsed?.DATABASE_URL;
  if (!url) {
    throw new Error(`No DATABASE_URL in services/${service}/.env`);
  }

  return url;
}

/**
 * `notification-service`'s database.
 *
 * Constructed with the driver adapter the service itself uses — the generated
 * client has no default datasource, so a bare `new PrismaClient()` throws.
 */
export function notificationDb(): NotificationPrisma {
  return new NotificationPrisma({
    adapter: new PrismaPg({
      connectionString: databaseUrl('notification-service'),
    }),
  });
}

/** `ticket-service`'s database, the same way. */
export function ticketDb(): TicketPrisma {
  return new TicketPrisma({
    adapter: new PrismaPg({
      connectionString: databaseUrl('ticket-service'),
    }),
  });
}

/** `auth-service`'s database, the same way. */
export function authDb(): AuthPrisma {
  return new AuthPrisma({
    adapter: new PrismaPg({ connectionString: databaseUrl('auth-service') }),
  });
}

/** `ingestion-service`'s database, the same way: the AI ledger's rows. */
export function ingestionDb(): IngestionPrisma {
  return new IngestionPrisma({
    adapter: new PrismaPg({
      connectionString: databaseUrl('ingestion-service'),
    }),
  });
}
