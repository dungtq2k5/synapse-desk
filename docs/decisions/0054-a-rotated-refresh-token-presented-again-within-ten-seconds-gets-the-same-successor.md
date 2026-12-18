# 0054 — A rotated refresh token presented again within ten seconds gets the same successor

**Status:** accepted · **Code:** `services/auth-service/src/modules/auth/auth.service.ts` (`refreshToken`, `rotatedAgain`, `replayed`), `services/auth-service/src/common/utils/refresh-successor.ts`, `packages/contracts/src/configs/auth.config.ts` (`REFRESH_REANSWER_WINDOW_MS`, `REFRESH_DEADLINE_MS`, `REFRESH_RETRY_DELAY_MS`), `packages/api-client/src/session-fetcher.ts`

## Decision

**A refresh token is spent once, and a spent one presented again is a replay, except in one case.** Within `REFRESH_REANSWER_WINDOW_MS` (10 seconds, by the database's clock) after the rotation, and only while the successor has never been used, presenting the rotated token again returns **the same successor**: the same refresh token, with a freshly signed access token. Nothing new is minted, and the successor's `expires_at` doesn't move. Past the window, once the successor was used, or when the stored successor can't be opened, it's a replay: the family is revoked, the device's trust with it, and `REFRESH_TOKEN_REPLAYED` is audited.

The successor is kept for that window **sealed under the old token**: AES-256-GCM, with a key derived by HKDF-SHA256 from the presented token and salted with the rotated row's id, stored on the rotated row (`successor_sealed`, beside `successor_id`). The server keeps only the old token's hash, so it can open the seal only when that token is presented again. The seal is cleared when the successor is used, and by the sweep once the window has passed.

**The spend is conditional:** `rotated_at IS NULL` in the update itself, so of several requests presenting one token at once exactly one rotates, and the others are re-answered within the window.

**Clients sign out only on a 401.** A refresh that gets no answer (a network error, a 5xx, a 429) is retried once after `REFRESH_RETRY_DELAY_MS` (1 second). If it fails again, the call fails and the session stays. The gateway's deadline for the refresh is `REFRESH_DEADLINE_MS` (5 seconds), and a row holds the window above the deadline plus the retry delay, so a lost answer's retry always lands inside it.

## Why

Strict rotation signed out people who did nothing wrong, in four ways measured or reproduced in this repository: a rotation that committed while its answer was lost (a dropped connection, or the gateway's deadline expiring while auth still waited on storage after the commit); two browser tabs sharing one cookie and refreshing at the same instant; two concurrent refreshes forking one family into two live successors; and clients that took any failed refresh (a 504, a 429) as "signed out".

The alternatives that lost:

- **Strict rotation, accepting the sign-outs.** Every two-tab user lost the session when their access tokens expired together.
- **Re-issue a new successor only for a bound install,** as another project chose: stronger against a thief, but SynapseDesk has no per-install secret to bind to, and the browser would gain nothing.
- **Answer "already rotated" for browsers only,** so a tab retries with the cookie it now holds: fixes two tabs, but a lost answer on the web or the app still ends the session.

## Consequences

- **A lost answer, a retry or a second tab keeps the session,** with no client cooperation beyond retrying: a second tab's `Set-Cookie` writes the same value.
- **A thief holding the old token gains it for ten seconds after each rotation.** Presenting it in that window returns the same successor the real client holds. Detection is delayed, not lost: the next rotation by either side makes the other's refresh a replay, and the family dies, at most one access-token lifetime (15 minutes) later.
- **A database leak alone yields no usable successor:** the seal opens only with the token whose hash is all the database holds.
- **Nothing slow may follow a session's commit.** The avatar's signed URL is fetched before the transaction in refresh and in every sign-in, and a remembered device is trusted in the same transaction as its session. A slow step after the commit is exactly how an answer gets lost.
- **A re-answer is a log line, not an audit row.** Two tabs re-answer every fifteen minutes for anyone who keeps two open, which would flood the tenant's audit log; the gateway's `auth_refresh_total{outcome}` (`rotated`, `reanswered`, `replayed`, `refused`, `failed`) shows a burst, and the log line names the family. A replay is audited.
