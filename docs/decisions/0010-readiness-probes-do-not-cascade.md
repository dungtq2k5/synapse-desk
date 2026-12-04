# 0010 — A readiness probe never gates on a peer

**Status:** accepted · **Code:** `services/*/src/modules/ops/`, the gateway's `modules/health/`

## Decision

`/health/ready` answers one question: *should traffic reach this instance?* Peer state belongs in the response body, never in the status code.

**A service's own store is not a peer.** The gateway's readiness gates on Redis: a bounded ping, and the clients that serve requests connected. Redis holds the session revocations, the rate limits, the socket handshake limits and presence, so a replica that can't reach it can't keep those guarantees. The health routes skip the rate limiter, so a probe never waits on Redis before its own check.

## Why

- **Cascading readiness turns one outage into a total one.** If the gateway reports unready because a peer is down, the load balancer pulls the gateway too — and every route that did not need that peer dies with it.
- **Even the strongest case fails.** A gateway arguably cannot work without `auth-service` — but JWTs verify locally against the public key, so a brief outage leaves existing sessions working. Pulling the gateway would end them.
- **A store fails differently from a peer.** A replica partitioned from Redis is the only one affected, so taking it out of rotation helps: the others serve fully. When Redis itself is down, every replica fails the same way whether it gates or not; gating makes that outage say so, rather than look healthy while each request waits on Redis or skips its limits.

## Consequences

- `/version` is read from the environment, **baked at build time**, and the build fails if the ARG is empty. A container has no `.git`, so a runtime `git rev-parse` returns nothing and the natural fallback is `"unknown"` — the answer you get at exactly the moment you need the real one.
- `/version` is served from **every** service. A rolling deploy where one service lagged is precisely the state this diagnoses, and a gateway-only endpoint cannot see it.
- `/metrics` binds a **separate internal listener**, not a route on the public app. A metrics endpoint reachable from the internet is an inventory of your traffic, error rates and queue depths.
