import { GatewayTimeoutException } from '@nestjs/common';
import { NEVER } from 'rxjs';
import {
  GENERATION_DEADLINE_MS,
  type RequestContext,
} from '@synapsedesk/contracts';
import { GRPC_DEADLINE_MS } from '@synapsedesk/grpc-proto';
import { AiGrpcClient } from './ai-grpc.client';

describe('AiGrpcClient: how long it waits for ticket-service', () => {
  const context = {
    sub: 'u-1',
    organizationId: 'org-1',
    permissionCodes: [],
    departmentIds: [],
  } as unknown as RequestContext;

  /** A client whose peer never answers. */
  const client = () => {
    const silent = () => NEVER;
    const built = new AiGrpcClient({
      getService: () => ({
        generateSummary: silent,
        generateDraft: silent,
        getSuggestions: silent,
        classifyTicket: silent,
        getSummary: silent,
        listSimilarTickets: silent,
      }),
    } as never);
    built.onModuleInit();
    return built;
  };

  /** Whether the call has failed after `ms`, and with what. */
  const after = async (call: Promise<unknown>, ms: number) => {
    let outcome: unknown = 'waiting';
    call.catch((error: unknown) => (outcome = error));
    await jest.advanceTimersByTimeAsync(ms);
    return outcome;
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    ['a summary', (c: AiGrpcClient) => c.generateSummary('t-1', context)],
    [
      'a draft',
      (c: AiGrpcClient) => c.generateDraft({ ticketId: 't-1' }, context),
    ],
    ['suggestions', (c: AiGrpcClient) => c.getSuggestions('t-1', context)],
    ['a classification', (c: AiGrpcClient) => c.classifyTicket('t-1', context)],
  ])(
    '**%s outlasts ticket-service’s own deadline**, then is a 504',
    async (_what, ask) => {
      expect(await after(ask(client()), GENERATION_DEADLINE_MS + 1_000)).toBe(
        'waiting',
      );
      expect(
        await after(ask(client()), GENERATION_DEADLINE_MS + 5_000),
      ).toBeInstanceOf(GatewayTimeoutException);
    },
  );

  it.each([
    ['a stored summary', (c: AiGrpcClient) => c.getSummary('t-1', context)],
    [
      'similar tickets',
      (c: AiGrpcClient) => c.listSimilarTickets('t-1', context),
    ],
  ])('%s generates nothing, so it keeps the short deadline', async (_, ask) => {
    expect(await after(ask(client()), GRPC_DEADLINE_MS)).toBeInstanceOf(
      GatewayTimeoutException,
    );
  });
});
