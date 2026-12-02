import {
  credentials,
  loadPackageDefinition,
  type ServiceError,
} from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import { createServer } from 'node:net';
import {
  GRPC_LOADER_OPTIONS,
  OPS_PROTO_PATHS,
  READINESS_SERVICE,
} from '@synapsedesk/grpc-proto';

/** A port nothing listens on right now, for a server a test starts itself. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** `grpc.health.v1.HealthCheckResponse.ServingStatus`, by number. */
const HEALTH_STATUS: Record<string, string> = {
  '0': 'UNKNOWN',
  '1': 'SERVING',
  '2': 'NOT_SERVING',
  '3': 'SERVICE_UNKNOWN',
};

type HealthClient = {
  Check: (
    request: { service: string },
    options: { deadline: Date },
    callback: (
      error: ServiceError | null,
      response?: { status: string },
    ) => void,
  ) => void;
  close: () => void;
};

/**
 * What a service's readiness probe would read: `grpc.health.v1.Health/Check`
 * for the readiness service, as the kubelet sends it. Rejects when nothing
 * answers on the port.
 *
 * @example await readinessOf('127.0.0.1:50252') // 'SERVING' | 'NOT_SERVING'
 */
export function readinessOf(
  address: string,
  timeoutMs = 3_000,
): Promise<string> {
  const definition = loadSync(OPS_PROTO_PATHS, GRPC_LOADER_OPTIONS);
  const health = (
    loadPackageDefinition(definition) as unknown as {
      grpc: {
        health: {
          v1: {
            Health: new (address: string, creds: unknown) => HealthClient;
          };
        };
      };
    }
  ).grpc.health.v1.Health;
  const client = new health(address, credentials.createInsecure());

  return new Promise<string>((resolve, reject) => {
    client.Check(
      { service: READINESS_SERVICE },
      { deadline: new Date(Date.now() + timeoutMs) },
      (error, response) => {
        client.close();
        if (error) reject(error);
        else
          resolve(
            HEALTH_STATUS[String(response?.status)] ?? String(response?.status),
          );
      },
    );
  });
}

/**
 * The stated shutdown order, written out here rather than imported from the
 * coordinator, so a coordinator that reorders its phases fails the rows:
 * readiness red, (the grace period), stop accepting, stop the work, the
 * JetStream drain, Prisma, then the Redis clients.
 */
export const STATED_SHUTDOWN_ORDER = [
  'readiness',
  'accepting',
  'work',
  'messaging',
  'database',
  'stores',
] as const;

/**
 * Asserts a shutdown ran in {@link STATED_SHUTDOWN_ORDER}: every step's phase
 * is at or after the previous step's, and every `required` step ran.
 *
 * @example expectShutdownOrder(coordinator.completed, ['database:prisma'])
 */
export function expectShutdownOrder(
  completed: readonly string[],
  required: readonly string[],
): void {
  const phaseOf = (step: string) =>
    (STATED_SHUTDOWN_ORDER as readonly string[]).indexOf(step.split(':')[0]);
  const order = completed.map(phaseOf);

  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(completed).toEqual(expect.arrayContaining([...required]));
}
