import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * The gateway calls a peer through `BaseGrpcClient.call()`, which sets the
 * deadline, packs the caller and records the latency. A bare
 * `firstValueFrom(service.method())` has no deadline: a peer that hangs holds
 * the page open for as long as it hangs.
 *
 * Scanned from the code: `firstValueFrom` is how a gRPC answer becomes a
 * promise, so each file using it is `BaseGrpcClient` or is named here.
 */
describe('the gateway calls peers through BaseGrpcClient', () => {
  const ALLOWED = [
    // The one place a peer is awaited.
    'services/api-gateway/src/common/grpc/base-grpc.client.ts',
    // Awaits the route handler, not a peer.
    'services/api-gateway/src/common/interceptors/cacheable.interceptor.ts',
  ];
  const AWAITS = /\b(firstValueFrom|lastValueFrom)\(/;

  const sources = () =>
    readListed(
      repoFiles('services/api-gateway/src').filter(
        (file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'),
      ),
    );

  it('**1. no other file awaits one**', () => {
    expect(
      sources()
        .filter(({ text }) => AWAITS.test(text))
        .map(({ path }) => path)
        .sort(),
    ).toEqual(ALLOWED);
  });

  it('2. the scan reaches the gateway, and sees a call', () => {
    expect(sources().length).toBeGreaterThan(300);
    expect(AWAITS.test('await firstValueFrom(users.listUsersByIds({}))')).toBe(
      true,
    );
  });
});
