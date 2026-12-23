/**
 * @file The AI-spend outbox gauges on `/metrics`.
 *
 * rag-service's outbox is read on scrape, as the job heartbeats are. The rows
 * program rag-service's `LedgerOutboxService` and scrape: the three numbers it
 * answers are the three gauges, and when it can't be reached they are absent,
 * never left at their last value, so an outbox nobody can see never reads as
 * empty.
 */
import { status as GrpcStatus } from '@grpc/grpc-js';
import { type Gateway, startGateway } from '../utils/gateway';
import { type Peers, startPeers } from '../utils/peers';
import { readRunState } from '../utils/run-state';
import { rowFor } from '../utils/pending';

describe('the AI-spend outbox gauges on /metrics', () => {
  let gateway: Gateway;
  let peers: Peers;

  const GAUGES = [
    'ai_spend_outbox_entries',
    'ai_spend_outbox_oldest_age_seconds',
    'ai_spend_outbox_dead_entries',
  ] as const;

  beforeAll(async () => {
    const { redisUrl, natsUrl } = readRunState();
    peers = await startPeers();
    gateway = await startGateway({
      ...peers.env,
      REDIS_URL: redisUrl,
      NATS_URL: natsUrl,
    });
  }, 90_000);

  afterAll(async () => {
    await gateway.stop();
    await peers.stop();
  });

  beforeEach(() => peers.reset());

  /** Each gauge's sample on one scrape, or `undefined` when it has none. */
  const scrape = async (): Promise<Record<string, number | undefined>> => {
    const response = await fetch(`${gateway.metricsUrl}/metrics`);
    expect(response.status).toBe(200);
    const body = await response.text();

    return Object.fromEntries(
      GAUGES.map((name) => {
        const match = new RegExp(
          `^${name}\\{owner_service="rag-service"\\} (\\S+)$`,
          'mu',
        ).exec(body);
        return [name, match ? Number(match[1]) : undefined];
      }),
    );
  };

  rowFor('Ops')(
    '**the outbox rag-service reports is the three gauges**',
    async () => {
      peers.rag
        .on('LedgerOutboxService/GetLedgerOutbox')
        .always({ entries: 7, oldestAgeSeconds: 1_234, deadEntries: 2 });

      await expect(scrape()).resolves.toEqual({
        ai_spend_outbox_entries: 7,
        ai_spend_outbox_oldest_age_seconds: 1_234,
        ai_spend_outbox_dead_entries: 2,
      });
      expect(
        peers.rag.calls('LedgerOutboxService/GetLedgerOutbox'),
      ).toHaveLength(1);
    },
  );

  rowFor('Ops')(
    'the read is timed under rag-service’s name on /metrics',
    async () => {
      peers.rag
        .on('LedgerOutboxService/GetLedgerOutbox')
        .always({ entries: 0, oldestAgeSeconds: 0, deadEntries: 0 });
      // Once to make the read, once to see it counted.
      await scrape();

      const response = await fetch(`${gateway.metricsUrl}/metrics`);
      expect(await response.text()).toMatch(
        /^grpc_client_duration_seconds_count\{peer="rag-service",code="OK"\} /mu,
      );
    },
  );

  rowFor('Ops')(
    '**an outbox rag-service can no longer report is absent, not its last value**',
    async () => {
      peers.rag
        .on('LedgerOutboxService/GetLedgerOutbox')
        .always({ entries: 3, oldestAgeSeconds: 40, deadEntries: 0 });
      await scrape();

      peers.reset();
      peers.rag
        .on('LedgerOutboxService/GetLedgerOutbox')
        .fail(GrpcStatus.UNAVAILABLE, 'rag-service is down');

      await expect(scrape()).resolves.toEqual({
        ai_spend_outbox_entries: undefined,
        ai_spend_outbox_oldest_age_seconds: undefined,
        ai_spend_outbox_dead_entries: undefined,
      });
    },
  );
});
