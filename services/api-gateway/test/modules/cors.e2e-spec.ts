import request from 'supertest';
import { of, throwError } from 'rxjs';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { grpcError, wirePage } from '../fixtures/wire';
import {
  API,
  E2eFixture,
  authenticatedAgent,
  bootstrapE2eTest,
} from '../utils';

/**
 * The CORS policy, exercised with an `Origin` header.
 *
 * **Every other suite in this repository sends none.** `supertest` does not set
 * `Origin`, and the `cors` middleware short-circuits on a request without one —
 * so 867 e2e tests passed over a policy that refused the only client the system
 * has, and the one value that looked maximally permissive (`CORS = *`) produced
 * no `Access-Control-Allow-Origin` at all on HTTP while allowing every socket
 * handshake.
 *
 * That is the whole reason this file exists: the property has no expression
 * inside a harness that never sends the header the property is about.
 */
describe('CORS (e2e)', () => {
  let fx: E2eFixture;

  /** The first origin `.env.test` allows. */
  const ORIGIN = 'http://localhost:5173';

  // **Spelled out rather than imported from `cors.config`.** The first draft of
  // this file looped over `CORS_METHODS` / `CORS_ALLOWED_HEADERS` /
  // `CORS_EXPOSED_HEADERS`, and sabotage showed all three tests still green
  // after deleting `PUT`, `Idempotency-Key` and `X-RateLimit-Remaining` from
  // those arrays: a test that iterates the value it guards moves with it, so it
  // proves only that the middleware honors whatever it is handed.
  //
  // These lists are the CLIENT's requirement, which is the thing that does not
  // change when someone edits the config. The response headers are the
  // exception, and test 5 reads them off the wire instead: they are whatever
  // the throttler actually writes, and a hand list of them is how four
  // never-sent names passed this file while the sent ones stayed unreadable. The companion scan
  // (`cors-contract.spec.ts`) derives the same requirement from the route
  // decorators, so a newly routed method is caught there rather than by
  // remembering to extend this array.
  const REQUIRED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const REQUIRED_REQUEST_HEADERS = [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Idempotency-Key',
    'x-apollo-operation-name',
    'apollo-require-preflight',
  ];

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  });

  afterAll(async () => {
    await fx.close();
  });

  it('1. **Answers an allowed origin, and credentials with it**', async () => {
    // `credentials` is what the HttpOnly access-token cookie needs, and it is
    // also why the origin must be echoed rather than `*`: the spec forbids the
    // wildcard on a credentialed request, so `*` is unusable here rather than
    // permissive.
    const response = await request(fx.app.getHttpServer())
      .get(`${API}/health`)
      .set('Origin', ORIGIN);

    expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('2. **Refuses an origin outside the list**', async () => {
    // Refusal is the ABSENCE of the header, not a status code — the request is
    // served and the browser discards the response. Asserting a 4xx here would
    // be asserting something `cors` never does.
    const response = await request(fx.app.getHttpServer())
      .get(`${API}/health`)
      .set('Origin', 'https://not-our-front-end.test');

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('3. **Every method the gateway routes is allowed by the preflight**', async () => {
    // `PUT` was missing while four routes used it — the "replace the whole set"
    // writes for roles, permissions and department membership — so a front end
    // could not change who can do what. Asserted over the whole list rather
    // than over `PUT` alone, so the next method to be routed is covered by the
    // same test.
    for (const method of REQUIRED_METHODS) {
      const response = await request(fx.app.getHttpServer())
        .options(`${API}/users`)
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', method);

      const allowed = new Set(
        (response.headers['access-control-allow-methods'] ?? '')
          .split(',')
          .map((value: string) => value.trim()),
      );

      expect([method, allowed.has(method)]).toEqual([method, true]);
    }
  });

  it('4. **Every header a browser must send survives the preflight**', async () => {
    // `Idempotency-Key` failed quietly: the request succeeds without it because
    // the service derives a key, so the front end looked fine while the guard
    // it exists to provide was absent. Apollo's two fail loudly and in the
    // wrong place — a CORS error about a header the developer never knowingly
    // sent, which reads as GraphQL being broken.
    const response = await request(fx.app.getHttpServer())
      .options(`${API}/billing/plan`)
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set(
        'Access-Control-Request-Headers',
        REQUIRED_REQUEST_HEADERS.join(','),
      );

    const allowed = new Set(
      (response.headers['access-control-allow-headers'] ?? '')
        .toLowerCase()
        .split(',')
        .map((value: string) => value.trim()),
    );

    for (const header of REQUIRED_REQUEST_HEADERS) {
      expect([header, allowed.has(header.toLowerCase())]).toEqual([
        header,
        true,
      ]);
    }
  });

  it('5. **Every rate-limit header the gateway SENDS is readable by the client**', async () => {
    // Read off the wire, not from a list: whatever the throttler writes on a
    // general route, on a named-tier route and on a refusal must be in the
    // `Access-Control-Expose-Headers` of the same response, or a cross-origin
    // front end cannot see it. A fresh email per run keeps the login bucket —
    // `ip:<ip>|acct:<email>` in Redis, for 15 minutes — this run's own.
    const email = `cors-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`; // NOSONAR
    // A wrong password, as auth-service answers it: a 401 the throttler
    // counts, rather than an unstubbed call failing as a 500.
    fx.stubs.auth.login.mockReturnValue(
      throwError(() =>
        grpcError(GrpcStatus.UNAUTHENTICATED, 'Invalid credentials'),
      ),
    );
    const login = () =>
      request(fx.app.getHttpServer())
        .post(`${API}/auth/login`)
        .set('Origin', ORIGIN)
        .send({ email, password: 'not-the-password' });

    // A general route that exists and is throttled. `/api/v1/health` was a
    // 404, which the throttler never sees, and the real `/health` probes skip
    // it.
    fx.stubs.department.listDepartments.mockReturnValue(of(wirePage([])));
    const responses = [
      await authenticatedAgent(fx.app, { permissionCodes: ['department.read'] })
        .get(`${API}/departments`)
        .set('Origin', ORIGIN),
    ];
    for (let attempt = 0; attempt < 6; attempt++) responses.push(await login());

    const unreadable: string[] = [];
    const sent = new Set<string>();
    for (const response of responses) {
      const exposed = new Set(
        String(response.headers['access-control-expose-headers'] ?? '')
          .toLowerCase()
          .split(',')
          .map((value) => value.trim()),
      );
      for (const header of Object.keys(response.headers)) {
        if (!/^(x-ratelimit-|retry-after)/u.test(header)) continue;
        sent.add(header);
        if (!exposed.has(header))
          unreadable.push(`${response.status} ${header}`);
      }
    }

    expect(unreadable).toEqual([]);
    // The floor: the requests above did exercise a named tier and a refusal,
    // so an empty `unreadable` is not a throttler that wrote nothing.
    // The general route was throttled, so it had headers to expose.
    expect(
      Object.keys(responses[0].headers).filter((h) =>
        h.startsWith('x-ratelimit-'),
      ),
    ).not.toEqual([]);
    expect(responses.map(({ status }) => status)).toEqual([
      200,
      ...Array.from({ length: 5 }, () => 401),
      429,
    ]);
    expect([...sent]).toEqual(
      expect.arrayContaining([
        'x-ratelimit-remaining-authtier',
        'retry-after',
        'retry-after-authtier',
      ]),
    );
  });

  it('6. **A request with no Origin is untouched** — Stripe and Resend webhooks', async () => {
    // Stripe's and Resend's webhooks send no `Origin`, and with a LIST
    // origin `cors` short-circuits on that and adds nothing. Measured, not
    // assumed: with `origin: '*'` the same request comes back carrying
    // `Access-Control-Allow-Origin: *`, so this test does fail if the config
    // regresses to the wildcard.
    //
    // It is also why every other suite is blind to the policy: no `Origin` is
    // the shape all of them take.
    const response = await request(fx.app.getHttpServer()).get(`${API}/health`);

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.status).toBeLessThan(500);
  });

  describe('the Origin check on a state-changing request', () => {
    const login = (headers: Record<string, string>, body: unknown = {}) => {
      const call = request(fx.app.getHttpServer()).post(`${API}/auth/login`);
      for (const [name, value] of Object.entries(headers))
        call.set(name, value);
      return typeof body === 'string'
        ? call.send(body)
        : call.send(body as object);
    };

    beforeEach(() => fx.stubs.auth.login.mockClear());

    it('**6. a foreign Origin is refused with 403, before any peer**', async () => {
      // `SameSite=Lax` does not cover a sibling subdomain, and a bodiless
      // cross-site POST passes the JSON-only rule; this is what refuses both.
      const response = await login({ Origin: 'https://evil.example.com' });

      expect(response.status).toBe(403);
      expect(fx.stubs.auth.login).not.toHaveBeenCalled();
    });

    it('6b. a bodiless foreign POST is refused too', async () => {
      const response = await request(fx.app.getHttpServer())
        .post(`${API}/auth/logout`)
        .set('Origin', 'https://evil.example.com');

      expect(response.status).toBe(403);
    });

    it("7. an allowed origin, the gateway's own, and no Origin all pass it", async () => {
      const statuses = [
        (await login({ Origin: ORIGIN })).status,
        (await login({ Host: 'gateway.test', Origin: 'http://gateway.test' }))
          .status,
        (await login({})).status,
      ];

      expect(statuses.filter((status) => status === 403)).toEqual([]);
    });

    it('8. a GET is never refused for its Origin', async () => {
      const response = await request(fx.app.getHttpServer())
        .get(`${API}/health`)
        .set('Origin', 'https://evil.example.com');

      expect(response.status).not.toBe(403);
    });

    it('9. a text/plain body from an allowed origin is still refused (415)', async () => {
      const response = await request(fx.app.getHttpServer())
        .post(`${API}/auth/login`)
        .set('Origin', ORIGIN)
        .set('Content-Type', 'text/plain')
        .send('{"email":"a@example.test","password":"x"}');

      expect(response.status).toBe(415);
    });
  });
});
