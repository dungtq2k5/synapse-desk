import { misdirectedPeers } from './peer-urls';
import type { ServiceSpec } from './services';

/** `misdirectedPeers` against made-up services and `.env` files. */
const spec = (pkg: string, port: number): ServiceSpec => ({
  pkg: `@synapsedesk/${pkg}`,
  dir: `services/${pkg}`,
  port,
  probe: { kind: 'grpc' },
});
const SERVICES = [spec('ingestion-service', 5004), spec('rag-service', 50255)];

const check = (envs: Record<string, Record<string, string>>) =>
  misdirectedPeers(SERVICES, (service) => envs[service.dir] ?? {});

describe('misdirectedPeers', () => {
  it('passes peer addresses on the ports the stack runs, in either spelling', () => {
    expect(
      check({
        'services/rag-service': { INGESTION_SERVICE_URL: 'localhost:5004' },
        'services/ingestion-service': {
          RAG_SERVICE_URL: 'http://127.0.0.1:50255',
        },
      }),
    ).toEqual([]);
  });

  it('names the file, the variable, its value and the port the peer runs on', () => {
    expect(
      check({
        'services/rag-service': { INGESTION_SERVICE_URL: 'localhost:50254' },
      }),
    ).toEqual([
      'services/rag-service/.env: INGESTION_SERVICE_URL is localhost:50254, but the stack runs ingestion-service on 5004',
    ]);
  });

  it('leaves alone a peer the stack does not run, and other variables', () => {
    expect(
      check({
        'services/rag-service': {
          STORAGE_SERVICE_URL: 'localhost:1',
          REDIS_URL: 'redis://localhost:1',
          INGESTION_SERVICE_URL_TIMEOUT: '5',
        },
      }),
    ).toEqual([]);
  });
});
