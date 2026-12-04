/**
 * @file The gateway with its Redis down, hung, or late (known gap 80).
 *
 * Every Redis caller on a request has a fallback (fail open, read through, ask
 * auth-service) and says so with a `FAIL_OPEN_LINES` line. These rows hold that
 * the fallback ANSWERS: a Redis that refuses or hangs costs a request about a
 * second per call, not the client's wait. And a gateway that boots before its
 * Redis still joins the cross-replica channel once Redis answers.
 *
 * **Its own Redis**, on a port this file chose: the run's Redis is shared by
 * every spec in every shard, and none may take it down.
 */

import { io, type Socket } from 'socket.io-client';
import { sign } from 'jsonwebtoken';
import {
  CLIENT_EVENTS,
  OrgStatus,
  REALTIME_EVENTS,
  REALTIME_SOCKET,
} from '@synapsedesk/contracts';
import { toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import { Session } from '../utils/client';
import { allowFailOpen } from '../utils/fail-open';
import {
  freePort,
  type Gateway,
  GATEWAY_ENV,
  startGateway,
} from '../utils/gateway';
import { type SpecRedis, startSpecRedis } from '../utils/infra';
import { type Peers, startPeers, TEST_KEYS } from '../utils/peers';
import { readRunState } from '../utils/run-state';
import { rowFor } from '../utils/pending';
import { track } from '../utils/started';

describe('the gateway while its Redis is down, hung or late (known gap 80)', () => {
  const ORGANIZATION = '55555555-5555-4555-8555-555555555555';
  const ALICE = '66666666-6666-4666-8666-666666666666';
  const BOB = '77777777-7777-4777-8777-777777777777';
  /** A fallback's bound is 1 s per Redis call; the rest is the request. */
  const FAIL_OPEN_WITHIN_MS = 1_800;

  let peers: Peers;
  let redisPort: number;
  let redis: SpecRedis | undefined;
  let env: Record<string, string>;
  let first: Gateway;
  let second: Gateway;
  const sockets: Socket[] = [];

  const token = (sub: string) =>
    sign(
      {
        sub,
        organizationId: ORGANIZATION,
        isSuperAdmin: false,
        departmentIds: [],
        permissionCodes: ['role.read'],
        isEmailVerified: true,
      },
      TEST_KEYS.access(),
      { algorithm: 'RS256', expiresIn: '15m' },
    );

  const connectClient = async (gateway: Gateway, sub: string) => {
    const socket = io(`${gateway.wsUrl}${REALTIME_SOCKET.namespace}`, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      extraHeaders: {
        cookie: `${GATEWAY_ENV.JWT_ACCESS_NAME}=${token(sub)}`,
      },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('no connection:ready')),
        10_000,
      );
      socket.once(REALTIME_EVENTS.connectionReady, () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('connect_error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    return socket;
  };

  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  /** Answers `/health` (liveness): the process is up and serving. */
  const live = async (gateway: Gateway | undefined) => {
    if (!gateway) return false;
    try {
      const response = await fetch(`${gateway.baseUrl}/health`, {
        signal: AbortSignal.timeout(1_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  };

  /** `/version`, timed: a throttled route whose only Redis call is the limiter. */
  const timedVersion = async (gateway: Gateway) => {
    const startedAt = Date.now();
    const response = await new Session(gateway.baseUrl).get('/version');

    return { status: response.status, ms: Date.now() - startedAt };
  };

  beforeAll(async () => {
    const { natsUrl } = readRunState();
    peers = await startPeers();
    peers.auth.on('OrganizationService/GetOrganizationStatus').always({
      status: toProtoOrgStatus(OrgStatus.ACTIVE),
      deleted: false,
    });
    redisPort = await freePort();
    env = {
      ...peers.env,
      REDIS_URL: `redis://127.0.0.1:${redisPort}/15`,
      NATS_URL: natsUrl,
    };
  }, 60_000);

  afterAll(async () => {
    for (const socket of sockets) socket.close();
    await first?.stop();
    await second?.stop();
    await redis?.stop();
    await peers?.stop();
  });

  rowFor('Tickets')(
    '**a gateway booted before its Redis joins the cross-replica channel once Redis answers**',
    async () => {
      // The boot touches Redis before it answers: the probe's own client, and
      // (on the HTTP limiter's first call) the throttler's.
      allowFailOpen('Rate-limit storage unavailable');
      let booting: Gateway | undefined;
      const launched = startGateway(env, (gateway) => (booting = gateway));
      const deadline = Date.now() + 90_000;
      while (!(await live(booting))) {
        if (Date.now() > deadline) throw new Error('never came up');
        await sleep(250);
      }
      // Later than any single command's bound: the adapter's subscribe, sent
      // at boot, must have waited for the connection rather than failed.
      await sleep(1_500);
      redis = track(startSpecRedis(redisPort));
      first = await launched;
      second = await startGateway(env);

      const watcher = await connectClient(first, BOB);
      const changer = await connectClient(second, ALICE);
      let seen = 0;
      watcher.on(
        REALTIME_EVENTS.presence,
        (frame: { data: { userId: string; state: string } }) => {
          if (frame.data.userId === ALICE && frame.data.state === 'busy') {
            seen += 1;
          }
        },
      );

      await changer.emitWithAck(CLIENT_EVENTS.presenceUpdate, {
        state: 'busy',
      });
      await sleep(1_000);

      expect(seen).toBe(1);
      expect(first.output()).not.toMatch(/adapter subscribe failed/u);
      // Closed, so no heartbeat or sweep of theirs lands in the outage rows.
      for (const socket of sockets.splice(0)) socket.close();
    },
    180_000,
  );

  rowFor('Ops')(
    '**Redis hung: readiness answers 503 within the probe timeout, and is ready again once Redis is**',
    async () => {
      const ready = () =>
        new Session(first.baseUrl).get<{
          data: { ready: boolean; dependencies: { redis: string } };
        }>('/health/ready');
      expect((await ready()).status).toBe(200);

      redis!.pause();
      try {
        const startedAt = Date.now();
        const response = await ready();

        expect(Date.now() - startedAt).toBeLessThan(3_000);
        expect(response.status).toBe(503);
        expect(response.body.data.ready).toBe(false);
        expect(['DOWN', 'UNKNOWN']).toContain(
          response.body.data.dependencies.redis,
        );
      } finally {
        redis!.unpause();
      }

      const deadline = Date.now() + 10_000;
      let back = await ready();
      while (back.status !== 200 && Date.now() < deadline) {
        await sleep(250);
        back = await ready();
      }
      expect(back.status).toBe(200);
      expect(back.body.data.dependencies.redis).toBe('UP');
    },
  );

  rowFor('Ops')(
    '**the probes never wait on the limiter**: liveness answers at once with Redis hung, and nothing fails open',
    async () => {
      const before = first.output().length;
      redis!.pause();
      try {
        const startedAt = Date.now();
        const response = await new Session(first.baseUrl).get('/health');

        expect(response.status).toBe(200);
        expect(Date.now() - startedAt).toBeLessThan(500);
      } finally {
        redis!.unpause();
      }
      expect(first.output().slice(before)).not.toMatch(
        /Rate-limit storage unavailable/u,
      );
    },
  );

  rowFor('Ops')(
    '**Redis hung: the limiter fails open within about a second, and says so**',
    async () => {
      allowFailOpen('Rate-limit storage unavailable');
      const before = first.output().length;
      redis!.pause();
      try {
        const { status, ms } = await timedVersion(first);

        expect(status).toBe(200);
        expect(ms).toBeLessThan(FAIL_OPEN_WITHIN_MS);
      } finally {
        redis!.unpause();
      }
      expect(first.output().slice(before)).toMatch(
        /Rate-limit storage unavailable/u,
      );
    },
  );

  rowFor('Ops')(
    '**Redis down: the limiter fails open at once, and says so**',
    async () => {
      allowFailOpen('Rate-limit storage unavailable');
      await redis!.stop();
      redis = undefined;
      const before = first.output().length;
      // Past ioredis's first reconnect, where the queue used to hold commands.
      await sleep(3_000);

      const { status, ms } = await timedVersion(first);

      expect(status).toBe(200);
      expect(ms).toBeLessThan(FAIL_OPEN_WITHIN_MS);
      expect(first.output().slice(before)).toMatch(
        /Rate-limit storage unavailable/u,
      );
    },
  );
});
