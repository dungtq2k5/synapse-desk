import { NOT_SERVING, SERVING } from '@synapsedesk/nest-common';
import { HealthCheckResponse_ServingStatus } from './generated/grpc/health/v1/health';

/** nest-common writes the health statuses as numbers; they are the proto's. */
describe('nest-common health statuses', () => {
  it('match grpc.health.v1 ServingStatus', () => {
    expect(SERVING).toBe(HealthCheckResponse_ServingStatus.SERVING);
    expect(NOT_SERVING).toBe(HealthCheckResponse_ServingStatus.NOT_SERVING);
  });
});
