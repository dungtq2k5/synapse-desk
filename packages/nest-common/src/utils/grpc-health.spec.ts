import {
  GrpcHealthService,
  NOT_SERVING,
  READINESS_PROBE_TIMEOUT_MS,
  SERVING,
  type DependencyProbe,
} from './grpc-health';

/**
 * The shared gRPC health service's behavior. That no service's readiness
 * probes another service is repo-guards' `grpc-health.spec.ts`, which reads
 * the services' sources.
 */
describe('GrpcHealthService', () => {
  const up = (name: string): DependencyProbe => ({
    name,
    check: () => Promise.resolve(true),
  });

  const down = (name: string): DependencyProbe => ({
    name,
    check: () => Promise.resolve(false),
  });

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('1. SERVING when every owned dependency is up', async () => {
    const health = new GrpcHealthService([up('postgres'), up('nats')]);

    await expect(health.readiness()).resolves.toEqual({ status: SERVING });
  });

  it('2. **Postgres down → NOT_SERVING for readiness, SERVING for liveness**', async () => {
    // The distinction, and it is not a nicety. A failing LIVENESS probe gets
    // the container killed, which repairs nothing when the cause is a database
    // — and does it on every replica at once, so the outage that was "reads are
    // failing" becomes "there is no service".
    const health = new GrpcHealthService([down('postgres'), up('nats')]);

    await expect(health.readiness()).resolves.toEqual({ status: NOT_SERVING });
    expect(health.liveness()).toEqual({ status: SERVING });
  });

  it('3. a probe that HANGS is bounded, not waited on', async () => {
    // A dependency that has stopped answering usually accepts the connection
    // and never replies. An unbounded check therefore burns the kubelet's whole
    // probe timeout and is counted as a failure anyway — having also held a
    // connection open for the duration. Wrong-and-fast beats right-and-too-late.
    jest.useFakeTimers();

    const health = new GrpcHealthService([
      { name: 'wedged', check: () => new Promise<boolean>(() => {}) },
    ]);

    const answer = health.readiness();
    jest.advanceTimersByTime(READINESS_PROBE_TIMEOUT_MS + 10);

    await expect(answer).resolves.toEqual({ status: NOT_SERVING });
    jest.useRealTimers();
  });

  it('4. a THROWING probe answers NOT_SERVING rather than erroring the RPC', async () => {
    // An exception escaping the handler answers the health check with a gRPC
    // error, which a kubelet reads as "unknown" rather than "not ready" — so a
    // service whose database is refusing connections would stay in rotation.
    const health = new GrpcHealthService([
      {
        name: 'exploding',
        check: () => Promise.reject(new Error('connection refused')),
      },
    ]);

    await expect(health.readiness()).resolves.toEqual({ status: NOT_SERVING });
  });

  it('5. **draining reports NOT_SERVING before the port closes**', async () => {
    // Without this a pod answers SERVING right up to the moment it stops
    // listening, so the load balancer keeps handing it work it will never
    // finish — every rolling deploy becomes a small burst of failed requests.
    const health = new GrpcHealthService([up('postgres')]);
    health.startDraining();

    await expect(health.readiness()).resolves.toEqual({ status: NOT_SERVING });
    // Liveness stays SERVING: the process is alive and is finishing its work.
    // Reporting otherwise would invite a restart mid-drain.
    expect(health.liveness()).toEqual({ status: SERVING });
  });
});
