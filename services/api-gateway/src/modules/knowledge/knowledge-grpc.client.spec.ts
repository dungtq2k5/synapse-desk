import { GatewayTimeoutException } from '@nestjs/common';
import { NEVER } from 'rxjs';
import {
  GENERATION_DEADLINE_MS,
  type RequestContext,
} from '@synapsedesk/contracts';
import { KnowledgeGrpcClient } from './knowledge-grpc.client';

describe('KnowledgeGrpcClient', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('**Ask waits as long as any generation does**, then is a 504', async () => {
    const client = new KnowledgeGrpcClient({
      getService: () => ({ ask: () => NEVER }),
    } as never);
    client.onModuleInit();
    let outcome: unknown = 'waiting';
    client
      .ask(
        {} as never,
        { permissionCodes: [], departmentIds: [] } as unknown as RequestContext,
      )
      .catch((error: unknown) => (outcome = error));

    await jest.advanceTimersByTimeAsync(GENERATION_DEADLINE_MS + 1_000);
    expect(outcome).toBe('waiting');
    await jest.advanceTimersByTimeAsync(4_000);
    expect(outcome).toBeInstanceOf(GatewayTimeoutException);
  });
});
