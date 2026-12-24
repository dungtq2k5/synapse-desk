import { REPO_ROOT } from '@synapsedesk/testing/repo-files';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The shared gRPC health service's RULE: that no service's readiness
 * references another service. That rule decays first, because "we depend on
 * it, so check it" always looks like diligence — and the consequence is the
 * readiness cascade one level down, where a single Postgres failure in one
 * service takes every service out of rotation. The service's behavior is
 * tested where it is defined, in nest-common's `grpc-health.spec.ts`.
 */
describe('GrpcHealthService', () => {
  /**
   * The static half.
   *
   * A grep-style assertion rather than a behavioral one, because the failure it
   * guards against is a line somebody ADDS in good faith. There is no state to
   * observe: a readiness probe that calls auth-service looks correct, passes its
   * own test, and only misbehaves when auth-service is down — which is exactly
   * when nobody wants to discover it.
   */
  describe('6. no service probes ANOTHER service', () => {
    const OPS_MODULES = [
      'services/auth-service/src/modules/ops/ops.module.ts',
      'services/ticket-service/src/modules/ops/ops.module.ts',
      'services/ingestion-service/src/modules/ops/ops.module.ts',
      'services/notification-service/src/modules/ops/ops.module.ts',
      'services/storage-service/src/modules/ops/ops.module.ts',
    ];

    /**
     * The clients a service uses to reach a PEER. Any of these appearing in an
     * ops module means a readiness probe has started depending on another
     * service being up.
     */
    const PEER_CLIENTS = [
      'AuthClient',
      'AuthGrpcClient',
      'TicketGrpcClient',
      'IngestionGrpcClient',
      'RagGrpcClient',
      'StorageReference',
      'AUTH_GRPC_CLIENT',
      'TICKET_GRPC_CLIENT',
      'INGESTION_GRPC_CLIENT',
      'RAG_GRPC_CLIENT',
      'STORAGE_GRPC_CLIENT',
      'NOTIFICATION_GRPC_CLIENT',
    ];

    it.each(OPS_MODULES)('%s references no peer client', (relative) => {
      const source = readFileSync(join(REPO_ROOT, relative), 'utf8');
      // Comments are where the rule is EXPLAINED — every one of these files
      // names auth-service to say why it is absent — so they are stripped
      // before the check. Without this the test would fail on its own
      // documentation.
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');

      const found = PEER_CLIENTS.filter((client) => code.includes(client));

      expect(found).toEqual([]);
    });

    it('**every gRPC service has one** — derived, not hand-listed', () => {
      // Guards the guard. A service added without an ops module would be
      // unprobeable AND silently exempt from the rule above, and `OPS_MODULES`
      // is a hand-written array — exactly the kind that stops being true.
      //
      // So the expected set is DERIVED from the filesystem: any app whose
      // startup (`main.ts`, or the `create-app.ts` it calls) calls
      // `connectGrpcServer` is a gRPC service and must be probeable. A new service
      // is covered the moment it exists, which is precisely when the omission
      // would otherwise be made.
      const grpcServices = readdirSync(join(REPO_ROOT, 'services'))
        .filter((app) =>
          ['src/main.ts', 'src/create-app.ts'].some((file) => {
            const path = join(REPO_ROOT, 'services', app, file);
            return (
              existsSync(path) &&
              readFileSync(path, 'utf8').includes('connectGrpcServer(')
            );
          }),
        )
        .sort();

      // All five gRPC services, not just whichever one a stale marker caught.
      expect(grpcServices).toEqual([
        'auth-service',
        'ingestion-service',
        'notification-service',
        'storage-service',
        'ticket-service',
      ]);
      expect(
        grpcServices.filter(
          (service) =>
            !OPS_MODULES.some((path) =>
              path.startsWith(`services/${service}/`),
            ),
        ),
      ).toEqual([]);
    });
  });
});
