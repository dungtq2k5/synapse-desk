import { GatewayTimeoutException, Logger } from '@nestjs/common';
import type { ClientGrpc } from '@nestjs/microservices';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { OrgStatus } from '@synapsedesk/contracts';
import { toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import { defer } from 'rxjs';
import type { RedisService } from '../redis/redis.service';
import type { CacheService } from '../cache/cache.service';
import { CACHE_SCOPES } from '../config/cache.config';
import { failOpenLines } from '@synapsedesk/testing/fail-open';
import { OrganizationStatusService } from './organization-status.service';

/** The four commands the status cache issues, in memory. */
class FakeRedis {
  readonly store = new Map<string, string>();

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string): Promise<'OK'> {
    this.store.set(key, value);
    return Promise.resolve('OK');
  }

  incr(key: string): Promise<number> {
    const next = Number(this.store.get(key) ?? '0') + 1;
    this.store.set(key, String(next));
    return Promise.resolve(next);
  }

  del(...keys: string[]): Promise<number> {
    return Promise.resolve(keys.filter((key) => this.store.delete(key)).length);
  }
}

describe('OrganizationStatusService', () => {
  const ORGANIZATION = 'org-1';

  /** A service whose status RPC answers with `answer()`, counting its calls. */
  const serviceWith = (answer: () => Promise<OrgStatus>) => {
    let calls = 0;
    const client = {
      getService: () => ({
        getOrganizationStatus: () =>
          defer(async () => {
            calls += 1;
            return { status: toProtoOrgStatus(await answer()), deleted: false };
          }),
      }),
    } as unknown as ClientGrpc;
    const cache = { invalidateScope: jest.fn().mockResolvedValue(0) };
    const redis = new FakeRedis();
    const service = new OrganizationStatusService(
      client,
      { client: redis } as unknown as RedisService,
      cache as unknown as CacheService,
    );
    service.onModuleInit();
    return { service, calls: () => calls, cache, redis };
  };

  it('caches a decision: two reads, one question', async () => {
    const { service, calls } = serviceWith(() =>
      Promise.resolve(OrgStatus.ACTIVE),
    );

    await service.get(ORGANIZATION);
    await service.get(ORGANIZATION);

    expect(calls()).toBe(1);
  });

  it('**a status read before a freeze and stored after it is never served**', async () => {
    // The race, without timing: the freeze lands while auth-service is still
    // answering ACTIVE. That answer is stored under the old generation, so
    // the next request asks again and sees FROZEN.
    let status = OrgStatus.ACTIVE;
    const { service, calls } = serviceWith(async () => {
      if (calls() === 1) {
        const answer = status;
        status = OrgStatus.FROZEN;
        await service.invalidate(ORGANIZATION);
        return answer;
      }
      return status;
    });

    const first = await service.get(ORGANIZATION);
    const second = await service.get(ORGANIZATION);

    expect([first.status, second.status]).toEqual([
      OrgStatus.ACTIVE,
      OrgStatus.FROZEN,
    ]);
    expect(calls()).toBe(2);
  });

  it("**invalidating also evicts the organization's cached `GET /organizations/current`**", async () => {
    const { service, cache } = serviceWith(() =>
      Promise.resolve(OrgStatus.ACTIVE),
    );

    await service.invalidate(ORGANIZATION);

    expect(cache.invalidateScope).toHaveBeenCalledWith(
      ORGANIZATION,
      CACHE_SCOPES.organizations,
    );
  });

  describe('an auth-service outage', () => {
    const KEY = `org-status:${ORGANIZATION}|#0`;
    const stored = (status: OrgStatus, freshUntil?: number) =>
      JSON.stringify({ status, deleted: false, freshUntil });

    /** Runs `read`, returning what it answered or threw, and the warnings logged. */
    const outcome = async (read: () => Promise<unknown>) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      let result: unknown;
      try {
        result = await read();
      } catch (error) {
        result = error;
      }
      const warnings = warn.mock.calls.map(([message]) => String(message));
      warn.mockRestore();

      return { result, warnings };
    };

    it.each([
      [
        'UNAVAILABLE',
        () =>
          Object.assign(new Error('down'), { code: GrpcStatus.UNAVAILABLE }),
      ],
      [
        'DEADLINE_EXCEEDED',
        () =>
          Object.assign(new Error('slow'), {
            code: GrpcStatus.DEADLINE_EXCEEDED,
          }),
      ],
      ['DEADLINE_EXCEEDED', () => new GatewayTimeoutException()],
    ])(
      '**serves a stale status when the call fails with %s, and warns**',
      async (code, failure) => {
        const { service, redis } = serviceWith(() => Promise.reject(failure()));
        redis.store.set(
          KEY,
          stored(OrgStatus.SUSPENDED_PAST_DUE, Date.now() - 1),
        );

        const { result, warnings } = await outcome(() =>
          service.get(ORGANIZATION),
        );

        expect(result).toEqual({
          status: OrgStatus.SUSPENDED_PAST_DUE,
          deleted: false,
        });
        expect(warnings).toEqual([
          `auth-service unreachable (${code}); serving the last known status of ${ORGANIZATION}`,
        ]);
      },
    );

    it('**any other failure refuses, stale entry or not**', async () => {
      const failure = Object.assign(new Error('bad'), {
        code: GrpcStatus.INTERNAL,
      });
      const { service, redis } = serviceWith(() => Promise.reject(failure));
      redis.store.set(KEY, stored(OrgStatus.ACTIVE, Date.now() - 1));

      expect((await outcome(() => service.get(ORGANIZATION))).result).toBe(
        failure,
      );
    });

    it('**no cached status refuses**', async () => {
      const failure = Object.assign(new Error('down'), {
        code: GrpcStatus.UNAVAILABLE,
      });
      const { service } = serviceWith(() => Promise.reject(failure));

      expect((await outcome(() => service.get(ORGANIZATION))).result).toBe(
        failure,
      );
    });

    it('an entry without `freshUntil` is fresh: an older replica wrote it', async () => {
      const { service, calls, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      redis.store.set(KEY, stored(OrgStatus.FROZEN));

      expect((await service.get(ORGANIZATION)).status).toBe(OrgStatus.FROZEN);
      expect(calls()).toBe(0);
    });

    it('a value not shaped as written is a miss, silently', async () => {
      const { service, calls, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      redis.store.set(KEY, JSON.stringify({ status: 7, deleted: 'no' }));

      const { result, warnings } = await outcome(() =>
        service.get(ORGANIZATION),
      );

      expect(result).toEqual({ status: OrgStatus.ACTIVE, deleted: false });
      expect(calls()).toBe(1);
      expect(warnings).toEqual([]);
    });

    it('**a status this build does not know is a miss**, not a cast', async () => {
      const { service, calls, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      redis.store.set(
        KEY,
        JSON.stringify({ status: 'ARCHIVED', deleted: false }),
      );

      const { result } = await outcome(() => service.get(ORGANIZATION));

      expect(result).toEqual({ status: OrgStatus.ACTIVE, deleted: false });
      expect(calls()).toBe(1);
    });

    it('**an unreadable generation asks auth-service, and says so** (known gap 80)', async () => {
      const { service, calls, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      jest
        .spyOn(redis, 'get')
        .mockRejectedValue(new Error('Connection is closed.'));

      const { result, warnings } = await outcome(() =>
        service.get(ORGANIZATION),
      );

      expect(result).toEqual({ status: OrgStatus.ACTIVE, deleted: false });
      expect(calls()).toBe(1);
      expect(warnings).toEqual([
        expect.stringMatching(
          /^Status generation unreadable, asking auth-service: Connection is closed/,
        ),
      ]);
      expect(failOpenLines(warnings.join('\n'))).toEqual(warnings);
    });

    it('writes `freshUntil` thirty seconds out', async () => {
      const { service, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      const before = Date.now();

      await service.get(ORGANIZATION);

      const { freshUntil } = JSON.parse(redis.store.get(KEY) ?? '{}') as {
        freshUntil: number;
      };
      expect(freshUntil).toBeGreaterThanOrEqual(before + 30_000);
      expect(freshUntil).toBeLessThanOrEqual(Date.now() + 30_000);
    });

    it('asks for this organization, and keeps the entry thirty seconds plus five minutes of staleness', async () => {
      const { service, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      const asked = jest.fn();
      (
        service as unknown as { organizationGrpcService: unknown }
      ).organizationGrpcService = {
        getOrganizationStatus: (request: unknown) => {
          asked(request);
          return defer(() =>
            Promise.resolve({
              status: toProtoOrgStatus(OrgStatus.ACTIVE),
              deleted: false,
            }),
          );
        },
      };
      const set = jest.spyOn(redis, 'set');

      await service.get(ORGANIZATION);

      expect(asked).toHaveBeenCalledWith({ organizationId: ORGANIZATION });
      expect(set).toHaveBeenCalledWith(KEY, expect.any(String), 'EX', 330);
    });

    it('serves an entry fresh until its `freshUntil`, and stale from that instant', async () => {
      const now = 1_000_000;
      jest.spyOn(Date, 'now').mockReturnValue(now);
      const { service, redis, calls } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );

      redis.store.set(KEY, stored(OrgStatus.FROZEN, now + 1));
      await expect(service.get(ORGANIZATION)).resolves.toEqual({
        status: OrgStatus.FROZEN,
        deleted: false,
      });
      expect(calls()).toBe(0);

      redis.store.set(KEY, stored(OrgStatus.FROZEN, now));
      await service.get(ORGANIZATION);
      expect(calls()).toBe(1);
      jest.restoreAllMocks();
    });

    it('a stored `null` is a miss, silently', async () => {
      const { service, redis, calls } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      redis.store.set(KEY, 'null');

      const { warnings } = await outcome(() => service.get(ORGANIZATION));

      expect(calls()).toBe(1);
      expect(warnings).toEqual([]);
    });

    it('stores nothing when the generation was unreadable', async () => {
      const { service, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      jest.spyOn(redis, 'get').mockRejectedValueOnce(new Error('ECONNREFUSED'));
      const set = jest.spyOn(redis, 'set');

      await outcome(() => service.get(ORGANIZATION));

      expect(set).not.toHaveBeenCalled();
    });

    it('says which status it could not invalidate', async () => {
      const { service, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      jest
        .spyOn(redis, 'incr')
        .mockRejectedValueOnce(new Error('ECONNREFUSED'));

      const { warnings } = await outcome(() =>
        service.invalidate(ORGANIZATION),
      );

      expect(warnings).toEqual([
        `Could not invalidate cached status for ${ORGANIZATION}: ECONNREFUSED!`,
      ]);
    });
  });

  describe('the cache, when auth-service is healthy', () => {
    const KEY = `org-status:${ORGANIZATION}|#0`;
    afterEach(() => jest.restoreAllMocks());

    it('**an entry without `freshUntil` is served as fresh, with no question asked**', async () => {
      const { service, redis, calls } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      redis.store.set(
        KEY,
        JSON.stringify({ status: OrgStatus.FROZEN, deleted: false }),
      );

      await expect(service.get(ORGANIZATION)).resolves.toEqual({
        status: OrgStatus.FROZEN,
        deleted: false,
      });
      expect(calls()).toBe(0);
    });

    it('**an entry with a status this build does not know is asked about again**', async () => {
      const { service, redis, calls } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      redis.store.set(
        KEY,
        JSON.stringify({ status: 'ARCHIVED', deleted: 'no' }),
      );

      await expect(service.get(ORGANIZATION)).resolves.toEqual({
        status: OrgStatus.ACTIVE,
        deleted: false,
      });
      expect(calls()).toBe(1);
    });

    it('**an unreadable cache falls through to auth-service, and says so under the service’s name**', async () => {
      const contexts: unknown[] = [];
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(function (this: { context?: string }) {
          contexts.push(this.context);
        });
      const { service, redis, calls } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );
      jest
        .spyOn(redis, 'get')
        .mockImplementation((key: string) =>
          key.startsWith('org-status-gen:')
            ? Promise.resolve(null)
            : Promise.reject(new Error('ECONNRESET')),
        );

      await expect(service.get(ORGANIZATION)).resolves.toEqual({
        status: OrgStatus.ACTIVE,
        deleted: false,
      });
      expect(calls()).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        'Status cache unavailable, falling through to auth-service: ECONNRESET!',
      );
      expect(contexts).toContain('OrganizationStatusService');
    });

    it('**invalidating bumps this organization’s generation**', async () => {
      const { service, redis } = serviceWith(() =>
        Promise.resolve(OrgStatus.ACTIVE),
      );

      await service.invalidate(ORGANIZATION);
      await service.invalidate(ORGANIZATION);

      expect(redis.store.get(`org-status-gen:${ORGANIZATION}`)).toBe('2');
    });
  });
});
