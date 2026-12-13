/**
 * @file Each service's peer addresses, held to the ports the stack runs those
 * peers on.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'dotenv';
import { REPO_ROOT, SERVICES, type ServiceSpec } from './services';

/** `INGESTION_SERVICE_URL` names `@synapsedesk/ingestion-service`, and so on. */
const PEER_URL = /^([A-Z]+)_SERVICE_URL$/u;

/** A service's own `.env`, as its `start:prod` reads it. */
const readEnv = (spec: ServiceSpec): Record<string, string> =>
  parse(readFileSync(join(REPO_ROOT, spec.dir, '.env')));

/**
 * One line per `*_SERVICE_URL` in a service's `.env` that points at a port the
 * stack doesn't run that peer on; empty when every address agrees.
 *
 * Held to `SERVICES`, the ports the harness actually starts, not to
 * `.env.example`: a local port change is fine when the harness uses it too.
 * A peer the stack doesn't run is not checked.
 *
 * @example misdirectedPeers() // ['services/rag-service/.env: INGESTION_SERVICE_URL is localhost:50254, but the stack runs ingestion-service on 5004']
 */
export function misdirectedPeers(
  services: readonly ServiceSpec[] = SERVICES,
  envOf: (spec: ServiceSpec) => Record<string, string> = readEnv,
): string[] {
  const portOf = new Map(services.map((spec) => [spec.pkg, spec.port]));
  const wrong: string[] = [];

  for (const spec of services) {
    for (const [name, value] of Object.entries(envOf(spec))) {
      const peer = PEER_URL.exec(name)?.[1];
      if (!peer) continue;
      const pkg = `@synapsedesk/${peer.toLowerCase()}-service`;
      const expected = portOf.get(pkg);
      if (expected === undefined) continue;

      const port = Number(
        new URL(value.includes('://') ? value : `grpc://${value}`).port,
      );
      if (port !== expected) {
        wrong.push(
          `${spec.dir}/.env: ${name} is ${value}, but the stack runs ${pkg.replace('@synapsedesk/', '')} on ${expected}`,
        );
      }
    }
  }

  return wrong;
}
