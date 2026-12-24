# API Endpoint Plan — SynapseDesk

**Scope:** every HTTP endpoint the `api-gateway` (BFF) must expose, plus the gRPC methods and NATS/WebSocket events each one is backed by.

**Base path:** `/api/v1` — the global prefix `api` (`GLOBAL_PREFIX`, and it must be that word) plus Nest URI versioning at `v1` ([ADR 0045](./decisions/0045-uri-versioning-under-the-same-paths.md)). Paths below omit both. A breaking change to a route is a `@Version('2')` on its controller, served beside `v1`, never an edit in place. `/health`, `/health/ready` and `/version` sit outside the prefix **and** are version-neutral.

---

## 0. Conventions

### 0.1 Request scoping (non-negotiable)

Per RDM §1.1, every authenticated request carries a JWT with `user_id`, `organization_id`, `is_super_admin`, and the user's `department_ids`. A gateway guard resolves this into a `RequestContext` (`packages/contracts/src/configs/identity.config.ts`) and it is forwarded on every gRPC call as metadata. **No endpoint accepts `organizationId` as a client-supplied parameter** — the only exceptions are the `/platform/*` Super Admin routes, where the tenant is an explicit path segment.

### 0.2 Auth column legend

| Marker | Meaning |
| :--- | :--- |
| `PUBLIC` | No token required |
| `USER` | Any authenticated tenant user |
| `SELF` | Authenticated user acting on their own record |
| `perm:code` | Requires the `permissions.code` shown (RBAC via `user_roles` ➔ `role_permissions`, RDM Tables 7–8) |
| `SUPER` | `users.is_super_admin = true` (`organization_id IS NULL`) |

### 0.3 Standard shapes

- **List endpoints:** `?page=&limit=&sortBy=&sortOrder=`, defaulting to `page=1`, `limit=10` (1–100), `sortBy=createdAt` and `sortOrder=ASC` — **uppercase**, `ASC` or `DESC`; `desc` is a 400. `sortBy` is allowlisted per resource, so a column a list cannot sort by is refused rather than ignored. Plus `?searchTerm=` **only** on lists that actually search — the rest refuse it with a 400 naming the property rather than silently ignoring it. The page arrives inside the standard envelope as `data: { items: [], meta: { totalItems, itemCount, itemsPerPage, totalPages, currentPage } }`. Soft-deleted rows are excluded unless `?includeDeleted=true`, which requires the module's `*.delete` permission (`department.delete`, `ticket.delete`, `user.delete`) and is checked in a guard, before the response cache.
- **Deletes:** `DELETE` performs a **soft delete** (sets `deleted_at` / `deleted_by_id`) on the six soft-deletable tables — `organizations`, `departments`, `users`, `documents`, `tickets` and `subscription_plans` (where it is called _retiring_ a plan). On every other resource `DELETE` means what the resource needs, and the row says which: a real removal (`/webhook-endpoints/:id`, `/attachments/:id`, `/notifications/devices/:id`, sessions), a **redaction** that keeps the row (`/tickets/:ticketId/messages/:messageId`), a **cancel** (`/ingestion-jobs/:id`), an **unassign** (`/tickets/:id/assign`), or clearing a value (`/users/me/avatar`, `/organizations/current/inbound-token`). There is no generic hard delete of a soft-deletable table over HTTP.
- **Restore:** `POST /<resource>/:id/restore` exists for `departments`, `documents`, `tickets`, `users` and — platform-only — `organizations` (`POST /platform/organizations/:id/restore`). **Not** for `subscription_plans`: a retired plan is never un-retired, which is exactly why its name uniqueness is a partial index rather than a full `@unique` (RDM Table 40).
- **Errors:** every failure has one body, `{ success: false, statusCode, path, timestamp, error, details? }`, written by `AllHttpExceptionFilter`. **`details` carries what a client acts on, so no client reads the sentence**, which is written for a person and may be reworded: a plan that doesn't fit (`details.overLimit`, see `POST /billing/plan`); a refusal for the organization's state (`details.organizationStatus`, see §0.4); **`details.code`**, a `RefusalCode`, with the data that code carries (`DOCUMENT_STORAGE_FULL`, `DOCUMENT_LIMIT_REACHED`, `DOCUMENT_TOO_LARGE` with `limitBytes`, `SLUG_TAKEN`, `DOMAIN_TAKEN`, `STATUS_CHANGE_REFUSED`, `STRIPE_PRICE_UNKNOWN` and `STRIPE_PRICE_OTHER_PRODUCT` with `stripePriceId`, `STRIPE_PRICE_IN_USE`, `PERMISSION_NOT_HELD` with `permissions`, `LAST_ORG_ADMIN`, `DEPARTMENT_HAS_MEMBERS` with `memberCount`, `PRIMARY_DEPARTMENT`); and **`details.fields`** on a 400 from validation, the refused fields by path (`["phoneNumber"]`, `["attachments.1.fileName"]`). A code this build doesn't send, or one a client doesn't know, is a refusal shown by its sentence — the mirror of the success envelope `{ success: true, message, warning, data }`, so a client branches on `success`. A gRPC error from a backing service is mapped to the matching HTTP status through `GRPC_TO_HTTP` in the same filter. The shape is deliberately **not** RFC 7807 Problem Details: there is no `type` URI, no `title`, and the content type is plain `application/json`.
- **A state-changing request from a foreign origin is refused:** `POST`, `PUT`, `PATCH` and `DELETE` carrying an `Origin` that isn't in `CORS` and isn't the gateway's own answer **403**, on both gateways. A request with no `Origin` passes (a server-to-server caller). Defense in depth beside the cookies' `SameSite=Lax`, which lets sibling subdomains through and doesn't stop a bodiless cross-site `POST` (an empty body reads as `{}`).
- **Idempotency:** `POST /billing/plan` accepts an `Idempotency-Key` header and forwards it to Stripe's own idempotency — that route creates an invoice, so a retry is a second charge. The header is **aspirational** on the other mutating AI/billing-relevant endpoints (`POST /tickets/:id/messages`, document upload): nothing reads it there yet.
- **Audit:** every non-GET endpoint marked ✎ writes an `audit_logs` row (action name given in the _Audit action_ notes under each domain).

### 0.4 Tenant lifecycle gate

A global interceptor checks `organizations.status` (RDM §1.8) before dispatch:

| Status | Allowed |
| :--- | :--- |
| `PENDING_ONBOARDING` | auth + `/onboarding/*` only |
| `ACTIVE` | everything |
| `SUSPENDED_PAST_DUE` | `GET` only + auth + billing |
| `FROZEN` | auth only (403 on all business routes) |

**A refusal for the organization's state carries `details.organizationStatus`** (`SUSPENDED_PAST_DUE` or `FROZEN`) beside the sentence, and so does the frozen sign-in refusal. A client recognizes it by that field, never by the words. `GET /users/me` answers in every status and carries `organizationStatus`, so a signed-in client can always tell which state it's in. **A billing event drops the gateway's cached status**, so a change from Stripe takes effect at once rather than after the cache's 30 seconds.

**`status` is written by Stripe, not by hand, once billing is live** (RDM §1.15). The enum was designed before billing existed and maps onto Stripe's subscription statuses unchanged — `active|trialing → ACTIVE`, `past_due|unpaid → SUSPENDED_PAST_DUE`, `canceled|incomplete_expired → FROZEN` — so this gate is the enforcement mechanism that was already built for it. `POST /platform/organizations/:id/status` remains, for platform-initiated `FROZEN` (compliance hold) which has no Stripe equivalent.

### 0.5 Quota gates

| Endpoint group | Checked against |
| :--- | :--- |
| `POST /users/invitations`, `POST /users` | `organizations.max_agent_seats` vs **active agents + outstanding `PENDING` invitations**. Counting only active agents would let an admin issue 50 invites against 10 seats and blow the quota on acceptance. Re-checked at `POST /users/invitations/:token/accept` — **409** if the tenant filled up in the interim. Expired invitations release their reservation automatically (RDM §1.8, Table 28). |
| `POST /documents` | `organizations.max_storage_bytes` vs `SUM(documents.file_size_bytes)` |
| **Every AI surface** — `POST /chat/conversations/:id/messages`, `POST /tickets/:id/ai/*`, greeting Layer 2, query reformulation, ingestion embeddings | `monthly_ai_token_budget` vs spend summed from **`ai_generations` (RDM Table 29)** since `billing_cycle_start` — **not** `ticket_messages`, which only sees chat answers and is blind to drafts, summaries, classifications and embeddings. Runtime check is a Redis counter (`quota:{org}:{cycle}`), reconciled against the ledger; the `SUM` is the definition, not the hot-path query. **The counter increment is synchronous and awaited; only the durable ledger row is fire-and-forget** — an asynchronous increment lets a burst of concurrent requests all read the same stale value and all pass the gate (RDM §1.14). See RDM §1.14 for the per-surface behavior at cap, which differs by surface and is summarized below. |

**At the cap, surfaces behave differently — and one of them is a product decision, not an error code:**

| Surface | Behavior |
| :--- | :--- |
| `POST /tickets/:id/ai/draft`, `/classify`, `/suggestions` | **402.** The agent works manually. Clean. |
| `POST /tickets/:id/ai/summary` — manual | **402.** Discretionary. |
| `/ai/summary` — auto-invoked on escalation | **Allowed inside a bounded 10% grace**, then 402. See the compounding note below. |
| `POST /chat/conversations/:id/messages` | **Persist the message, then auto-escalate** to `organizations.default_department_id` and tell the user a human will respond. Returning "AI unavailable" would leave the question unanswered — worse than a slower answer. |
| Greeting detection, Layer 2 | **Stops** (it is an LLM call). Regex-only; unmatched → treated as factual → escalation path above. The greeting _reply_ is a canned lookup, not a generation, so it is unaffected at any budget. |
| `POST /knowledge/search` | **200 with `degraded: "LEXICAL_ONLY"`** — the FTS arm costs nothing, so corpus diagnostics survive the cap. |
| `POST /knowledge/ask` | **402.** Retrieval could degrade; the answer cannot. |
| Ingestion embeddings | `ingestion_jobs` stay **`QUEUED`**, resumed at cycle roll. Not failed — a tenant who overspent on chat should not also lose document onboarding, and failing discards work already done. |

**Every 402 above travels as `PERMISSION_DENIED` with an `[http:402]` marker**, which the gateway's exception filter strips and obeys — without it the cap surfaces as **403** and sends an admin hunting role grants for a billing problem (`http-status-hint.ts`). **Every route that can return it declares it** — `POST /knowledge/ask` and the four generating `/tickets/:id/ai/*` routes. `GET /tickets/:id/ai/summary` does not, and should not: it reads a stored row and spends nothing. A generating route added later must carry `'402'` in its `@ApiFilterErrors`, or the spec will describe its billing refusal as a permissions failure.

**Two failures compound at the cap.** Deflection stops, so ticket volume spikes 3–5× — and every one of those tickets arrives without an AI summary, because summaries are an AI surface too. Agents get several times the work with none of the context that makes them fast. Hence the grace row: an escalation summary is the cheapest call the system makes and is worth most exactly when the queue floods. Bounded at 10%, because an unbounded exemption is not a cap.

**Threshold alerts** fire at **80% / 95% / 100%** to holders of `organization.update`, using `notifications.event_id = "quota:{orgId}:{cycleStartEpoch}:{threshold}"` — `UNIQUE (recipient_id, event_id)` makes each threshold fire exactly once per cycle, and putting the cycle in the key means `POST /platform/organizations/:id/billing-cycle/reset` re-arms them with no extra bookkeeping. 100% uses `priority = CRITICAL` to bypass quiet hours. **The 80% message must state the operational consequence** — _"at 100%, all self-service questions will route to your agents"_ — because at a 70–80% deflection rate, hitting the cap is a 3–5× spike in agent queue volume, not a billing footnote.

---

## 1. Domain A — Auth, Identity & Access (`auth-service`)

### 1.1 Authentication — `/auth`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/auth/register` | Sign up. Auto-joins a tenant when the email domain matches `organizations.allowed_email_domains`/`domain`; otherwise creates a `PENDING_ONBOARDING` org. The "already registered" check is scoped to the **tenant being joined**, not global (RDM §1.10) — the same address may legitimately hold an account in another tenant. **It never says whether the address is taken:** a taken address gets exactly what a new sign-up gets, `{ email, requiresEmailVerification: true }`, and no 409. The address's owner gets a `SIGN_UP_ATTEMPT` email instead, linking to sign-in and password reset, at most once an hour per address. Both paths finish no sooner than 100 ms after hashing the password, so their timing matches too. It doesn't sign the person in. | PUBLIC |
| POST | `/auth/login` | Email + password. Returns tokens; **or** `{ requiresTwoFactor: true, twoFactorToken }` when `is_two_factor_enabled` (or `enforce_two_factor`) and the request's device-trust cookie holds no token matching one of this account's `trusted_devices` rows with `trusted_until > NOW()`; **or** `{ requiresTenantSelection: true, tenantSelectionToken, tenants[] }` when the address resolves to accounts in more than one tenant (RDM §1.10). Every candidate row is password-checked even after a match, so response time does not leak how many tenants an address belongs to. **Its timing doesn't reveal an address:** with no password to check (no account, or only Google-only accounts), it still runs one bcrypt comparison, against a dummy hash made at boot with the same cost, so an unknown address takes as long as a wrong password (about 200 ms at 12 rounds). An address holding accounts in N organizations pays N comparisons. **A frozen organization's member is refused** with "This organization can't be opened. Contact support to restore access." and `details.organizationStatus: FROZEN`. **A Super Admin must use two-step:** without it, every sign-in door (password, after choosing a tenant, Google) answers `requiresTwoFactorSetup`; with it, a code is asked every time, even on a trusted device, and "remember this device" is ignored (no device token, nothing trusted). A Super Admin already signed in keeps the session until it ends; a refresh doesn't re-check. The challenge answer carries `canRememberDevice`: `false` for a Super Admin, so a client hides the box. | PUBLIC |
| POST | `/auth/login/tenant` | Exchange `tenantSelectionToken` + `{ organizationId }` for tokens. **401** if `organizationId` is outside the token's verified candidate set. The 2FA challenge is evaluated _after_ this step, since `enforce_two_factor` is per-tenant. The tenant list is only ever emitted after a password has verified, so this pair never becomes an unauthenticated "which tenants own this address?" oracle. | PUBLIC |
| POST | `/auth/refresh` | Rotate the refresh token. Looks the presented token up by `refresh_token_hash`, stamps `rotated_at` on the old row, and inserts a successor carrying the **same `family_id`**. Three distinct outcomes: unknown hash → **401**; hash found with `rotated_at` already set → **replay detected**, revoke every row in that `family_id` and **401**; otherwise → new token pair. | PUBLIC (cookie) |
| POST | `/auth/logout` | Revoke the current session — expires every row in its `family_id`, not just the current token. | USER |
| POST | `/auth/logout/all` | Revoke every session for the user across all families ("log out of all devices", RDM §1.5). | USER |
| GET | `/users/me` | Current user + org + departments + effective permission codes. Primary bootstrap call for the SPA. **Implemented.** Lives under `/users` rather than `/auth` because it is a profile read, not an authentication operation; there is deliberately no separate `GET /me`. Also `organizationStatus`; it answers in every organization status. Also `isSuperAdmin`. Also `organizationName`, readable when the organization is frozen. | USER |
| POST | `/auth/password/forgot` | Create a `password_reset_tokens` row (hashed token, `ip_address`, `user_agent`, 1h `expires_at`) and email the reset link. When the address holds accounts in several tenants (RDM §1.10), issue **one row per matching account** and send a single email containing one link per organization, each labeled with its tenant name. Always **202**, whether or not the address exists — no user enumeration. Every path (unknown address, every account locked, sent) finishes no sooner than 50 ms (`FORGOT_PASSWORD_FLOOR_MS`), the same `untilElapsed` rule sign-up uses. | PUBLIC |
| GET | `/auth/password/reset/:token` | Validate a reset token before rendering the form (`is_used = false AND expires_at > NOW()`). Returns `{ valid, email? }` — **410** on used/expired. | PUBLIC |
| POST | `/auth/password/reset` | Consume the token: set `is_used = true`, write the new `password_hash`, invalidate the user's other outstanding tokens, and **revoke every `device_sessions` row**. | PUBLIC |
| PATCH | `/auth/password` | Change password (requires current password). Revokes all _other_ sessions. A wrong current password is **403** ("The password or code is wrong."), not 401: the caller is signed in, and a 401 would make a client refresh and resend it. | SELF |

**OTP challenges** — email/phone ownership, backed by `otps` (§1.9 of the RDM):

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/auth/email/verify/request` | Issue an `otps` row (`purpose = EMAIL_VERIFICATION`, `target = users.email`) and mail the code (`OTP_LENGTH` digits, 6 by default; the answer's `codeLength` says how many). Invalidates the user's prior outstanding email codes; Redis-rate-limited per user. | USER |
| POST | `/auth/email/verify` | Submit `{ code }`. On match → `is_email_verified = true`. On mismatch → `attempts_count++`; at `max_attempts` the code is burned (`is_used = true`) and the response is **429** with `mustRequestNewCode: true`. | USER |
| POST | `/auth/phone/verify/request` | Issue an `otps` row (`purpose = PHONE_VERIFICATION`) and SMS the code. `{ phoneNumber }` in the body becomes `otps.target`, which lets this same endpoint serve **first-time verification and change-of-number** — `users.phone_number` is not touched until the code for that exact target verifies. | SELF |
| POST | `/auth/phone/verify` | Submit `{ code }`. On match, copy `otps.target` into `users.phone_number` and set `is_phone_verified = true`. Same attempt-counter semantics as above. | SELF |
| GET | `/auth/otp/status` | `?purpose=` — outstanding-challenge state for the resend UI: `{ pending, target (masked), expiresAt, attemptsRemaining, codeLength }`. Never returns `code_hash`. | SELF |

**Google sign-in** — implemented, and it doubles as sign-up:

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/auth/google` | Verify a Firebase-issued Google ID token, upsert the user with `password_hash = NULL`, resolve the tenant, issue tokens. Returns the **same three-way outcome** as `POST /auth/login` — Google proves only the first factor, so the account may still owe 2FA, and the address may still resolve to several tenants. **A Google sign-up on a domain no organization admits founds a new organization, and its founder is its Org Admin**, the same founder rule as `POST /auth/register`. | PUBLIC |

**OAuth 2.0 / OIDC redirect flow** (tech-stack §7) — **DEFERRED.** `POST /auth/google` covers Google end-to-end; the redirect flow earns its keep only when adding a second provider (GitHub) or enterprise SSO. Specified here so the shape is settled when that day comes:

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/auth/oauth/:provider` | Redirect to provider (`provider ∈ google \| github`). Accepts `?organizationSlug=` or `?invitationToken=`, carried through the OAuth `state` parameter so the callback knows which tenant is intended. | PUBLIC |
| GET | `/auth/oauth/:provider/callback` | Exchange code, upsert user with `password_hash = NULL`, issue tokens. The provider returns a verified address but **not** a tenant: resolve it from `state`, else from a domain match, else fall back to the same `requiresTenantSelection` response as `POST /auth/login` (RDM §1.10). | PUBLIC |
| GET | `/auth/oauth/connections` | List linked providers for the current user. | SELF |
| DELETE | `/auth/oauth/:provider` | Unlink a provider (blocked if it is the only credential). | SELF |

**Invitations** — backed by `user_invitations` (RDM Table 28), seat-quota gated:

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/users/invitations` ✎ | Invite one or many. Body is a single object **or** an array of `{ email, roleIds[], departmentIds[], primaryDepartmentId? }`. An array is stamped with a shared `batch_id`. Partial success is the norm, so a bad address never fails the batch: **207** with `{ created: [...], failed: [{ email, reason }] }`. Seat-gated on active agents + PENDING invites. **Seats are a plan limit: 402**, not 429 ("No seats left. Revoke a pending invitation or change the plan to add people."). A batch the preview says won't fit is refused whole. | perm:`user.invite` |
| POST | `/users/invitations/preview` | Each row that can't be sent carries a nullable `code` beside its `reason` (`ALREADY_PENDING`, `ALREADY_HAS_ACCOUNT`, `NO_SEATS`), as a failed row of the send does. Dry-run a list before sending: flags addresses already in this tenant, malformed addresses, unknown role/department ids, and projected seat overrun. No rows written, no mail sent. For a 200-person import this is the difference between a clean rollout and 40 support tickets. | perm:`user.invite` |
| GET | `/users/invitations` | List invitations. Filters `?status=PENDING\|ACCEPTED\|REVOKED\|EXPIRED&batchId=&q=`. Returns `resentCount`, `lastSentAt`, `expiresAt`, inviter. Never returns `token_hash`. | perm:`user.read` |
| GET | `/users/invitations/:id` | Single invitation detail incl. resolved role/department names. | perm:`user.read` |
| POST | `/users/invitations/:id/resend` ✎ | Re-send. **Rotates the token** — the previous link dies immediately, same discipline as password reset. Increments `resent_count`, stamps `last_sent_at`, extends `expires_at`. Redis rate-limited per invitation id so the endpoint cannot be weaponized into an email bomb. **409** unless `status = PENDING`. | perm:`user.invite` |
| DELETE | `/users/invitations/:id` ✎ | Revoke: `status = REVOKED`, stamps `revoked_by_id`/`revoked_at`, releases the seat reservation. Row retained for audit. **409** if already `ACCEPTED`. | perm:`user.invite` |
| GET | `/users/invitations/token/:token` | Public preview. Path segment `token/` disambiguates it from `GET /users/invitations/:id` below — two bare `:param` patterns on one path cannot coexist in Nest. Returns: `{ organizationName, inviterName, roleNames[], email (masked), expiresAt }`. The inviter's name is the strongest anti-phishing signal in the email, so it is worth exposing. Rate-limited by IP; **410** on revoked/expired/accepted. | PUBLIC |
| POST | `/users/invitations/accept` | Redeem. **Token travels in the body, not the path** — a single-use secret in a URL lands in access logs, browser history and `Referer` headers; same discipline as `POST /auth/password/reset`. The password follows the one rule every password a person sets follows (8+ characters, with a lowercase letter, an uppercase letter, a digit and a symbol: `PASSWORD_POLICY` in `@synapsedesk/contracts`). Creates the user with `is_email_verified = true` (delivery to the address is the same ownership proof an OTP provides), write `user_roles` + `user_departments` from the validated arrays, link `accepted_user_id`, issue tokens. Re-validates seat quota (**409**), tenant status (**403** unless `ACTIVE`/`PENDING_ONBOARDING`), and each role/department id — ids that no longer resolve are skipped and reported, never fatal. **402 when the organization has no free seat**, worded for the invitee ("Ask the person who invited you to free a seat…"); the invitation stays valid. | PUBLIC |

_Audit actions:_ `USER_LOGIN`, `USER_LOGIN_FAILED`, `USER_LOGOUT_ALL`, `REFRESH_TOKEN_REPLAYED` (family revoked — high-severity, should alert; a re-answer within the window is not audited), `DEVICE_TRUSTED`, `DEVICE_TRUST_REVOKED`, `PASSWORD_RESET_REQUESTED` (with `ip_address`/`user_agent` from the token row), `PASSWORD_RESET_COMPLETED`, `PASSWORD_CHANGED`, `EMAIL_VERIFIED`, `PHONE_VERIFIED`, `PHONE_NUMBER_CHANGED`, `OTP_ATTEMPTS_EXCEEDED`, `USER_INVITED`, `INVITE_ACCEPTED`, `INVITE_RESENT`, `INVITE_REVOKED`, `INVITE_EXPIRED` (written by the pruning cron with `user_id = NULL`), `OAUTH_LINKED`.

### 1.2 Two-Factor Auth — `/auth/2fa`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/auth/2fa/setup` | Generate + encrypt `two_factor_secret`, return `otpauth://` URI and QR data URL. Not yet enabled. | SELF, or the sign-in challenge (`mfa_token`) |
| POST | `/auth/2fa/enable` | Confirm a TOTP code → `is_two_factor_enabled = true`; returns the one-time plaintext backup codes. auth-service can also finish the sign-in when given the sign-in challenge; this gateway doesn't pass it, so here the person signs in with `/auth/2fa/authenticate` next. | SELF, or the sign-in challenge (`mfa_token`) |
| POST | `/auth/2fa/authenticate` | **Second leg of login.** Exchange the `two_factor` challenge cookie + TOTP (or backup code) for tokens. With `rememberDevice`, issues a device secret → a `trusted_devices` row (`token_hash`, `trusted_until = NOW() + 30d`), added to the list in the HTTP-only `SameSite=Strict` device cookie (up to 5 accounts per browser). Lives here rather than at `/auth/login/2fa` so all six 2FA operations share one controller. | PUBLIC (cookie) |
| DELETE | `/auth/2fa` | Disable 2FA (requires TOTP + password). **400** (`FAILED_PRECONDITION`) when `organizations.enforce_two_factor = true`; the same status as disabling it when it isn't on, so a client tells the two apart by the organization's setting, which it already reads to disable the action. A wrong password or code is **403**. **Refused for a Super Admin:** "Super Admins must use two-factor authentication". | SELF |
| POST | `/auth/2fa/backup-codes` | Regenerate `two_factor_backup_codes` (30d expiry). Invalidates unused codes; **dedupe-checks generated codes** — `generateBackupCodes()` is `Set`-based, so a batch can never contain the same code twice. A wrong password is **403**, as on `PATCH /auth/password`. | SELF |
| GET | `/auth/2fa/backup-codes` | Metadata only — count remaining, `is_used`, `expires_at`. Never returns hashes or plaintext. | SELF |

**A TOTP code is accepted once** (RFC 6238 §5.2). `users.two_factor_last_time_step` records the last accepted 30-second step, and a code from that step or an earlier one is refused, on `authenticate`, `enable` and the disable route alike. The step is written by a conditional update, so of two concurrent submissions of one code exactly one succeeds. The code that turned two-factor on can't then sign in: the next leg waits for the app's next code. Backup codes were already single-use.

### 1.3 Device Sessions — `/auth/sessions`

**auth-service records each revocation** (`revoked-session:{family}` in Redis, for one access-token lifetime, in `REDIS_URL`'s database, never `REDIS_DB`'s) for a gateway to enforce, and every access token carries `sid`, its session family. **This gateway doesn't check it:** a revoked device keeps working until its access token expires, up to 15 minutes. The Java gateway refuses it at once.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/auth/sessions` | List own sessions. **Must filter `rotated_at IS NULL AND expires_at > NOW()`** — spent rotation rows are retained for replay detection and would otherwise surface as one bogus "device" per refresh. One entry per `family_id`. Returns `device_name`, `ip_address`, `is_trusted`, `trusted_until`, `expires_at`, `current: bool`. | SELF |
| DELETE | `/auth/sessions/:id` | Revoke one session — expires the whole `family_id`, so a rotation already in flight cannot outlive the revocation. | SELF |
| DELETE | `/auth/sessions/:id/trust` | Drop device trust for one session (delete the `trusted_devices` row it names) while leaving it logged in. | SELF |
| DELETE | `/auth/sessions/trusted` | Un-trust every device → forces 2FA everywhere. Sessions stay alive. | SELF |
| GET | `/users/:userId/sessions` | Admin view of another user's sessions. | perm:`user.session.read` |
| DELETE | `/users/:userId/sessions` ✎ | Admin force-logout of a user (incident response). | perm:`user.session.revoke` |

### 1.4 Organizations (own tenant) — `/organizations/current`

Tenant admins only ever address their **own** org; the tenant comes from the JWT, not the URL.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/organizations/current` | Tenant profile + status + quotas. Also `analyticsRangeDays`: the longest range one analytics read may span (the platform's and the plan's limit), so a date picker can stop at it. | USER |
| PATCH | `/organizations/current` ✎ | Update `name`, `slug`, `domain`. `slug` must match `^[a-z0-9]+(-[a-z0-9]+)*$` and is **lowercased before the pattern runs** — the service has always canonicalized case here, so refusing `ACME-CORP` would turn a working request into a 400; `acme corp` and `acme/corp` are refused, which nothing ever fixed. A collision answers **409**, never a silent suffix, because the slug appears in URLs. `name` rejects **emoji only**, not non-Latin scripts — a tenant legitimately named in Japanese must be representable. **The 409 names its field:** "That address is already taken by another organization." for the slug, "That domain is already used by another organization." for the domain. | perm:`organization.update` |
| GET | `/organizations/current/settings` | Security governance: `enforce_two_factor`, `allowed_email_domains`. Also `inboundAddress`, the current inbound support address, `null` when inbound email is off. The bare token never leaves the gateway. | perm:`organization.read` |
| PATCH | `/organizations/current/settings` ✎ | Update the above. Enabling `enforce_two_factor` flags all users for enrollment. | perm:`organization.update` |
| GET | `/organizations/current/usage` | Live meters: seats used/max, storage used/max, AI tokens used/budget, `billing_cycle_start`. **A meter with no number says why** in `unavailableReason`: `READ_FAILED` (try again) or `NOT_AVAILABLE`. **The AI allowance meter is read from the counter the allowance gate charges**, against the budget, both in micros; an unreadable counter is `READ_FAILED`, never 0. | perm:`organization.read` |
| GET | `/organizations/current/onboarding` | Onboarding checklist state (departments created, first doc indexed, agents invited). | perm:`organization.read` |
| POST | `/organizations/current/onboarding/complete` ✎ | `PENDING_ONBOARDING` → `ACTIVE`. Refused with **400**, naming the open steps ("Finish every setup step first: …"), unless every step in the onboarding checklist is complete; **409** when the organization isn't `PENDING_ONBOARDING`. | perm:`organization.update` |
| POST | `/organizations/current/inbound-token` ✎ | Issue the tenant's inbound support address, **or rotate it** — the same route for both, because "enable" and "rotate" differ only in whether a token already exists, and a separate rotate endpoint would make a client decide which to call. `organization.update` rather than self-service: the token is a **routing key**, so rotating it stops the old address delivering immediately and an end user able to call this could take down their own tenant's support address. No id in the path — the tenant comes from the verified caller. **[ADR 0018](./decisions/0018-inbound-email-routing-and-threading.md).** | perm:`organization.update` |
| DELETE | `/organizations/current/inbound-token` ✎ | Switch inbound email off, returning the tenant to the state one that never enabled it is already in. Idempotent — the caller's intent is satisfied either way. | perm:`organization.update` |
| DELETE | `/organizations/current` ✎ | Request tenant offboarding (soft delete; may require Super Admin confirmation). | perm:`organization.delete` |

### 1.5 Departments — `/departments`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/departments` | List departments in tenant (+ member counts, open-ticket counts). | perm:`department.read` |
| POST | `/departments` ✎ | Create. | perm:`department.create` |
| GET | `/departments/:id` | Detail. | perm:`department.read` |
| PATCH | `/departments/:id` ✎ | Update `name`, `description`. | perm:`department.update` |
| DELETE | `/departments/:id` ✎ | Soft delete. **409** if it still owns open tickets — require reassignment first. | perm:`department.delete` |
| POST | `/departments/:id/restore` ✎ | Undo soft delete. | perm:`department.delete` |
| GET | `/departments/:id/members` | Members (via `user_departments`), flagging `is_primary`. | perm:`department.read` |
| POST | `/departments/:id/members` ✎ | Bulk add users (`{ userIds[], isPrimary? }`) → `user_departments`, stamps `assigned_by_id`. | perm:`department.member.assign` |
| DELETE | `/departments/:id/members/:userId` ✎ | Remove a user from the department. | perm:`department.member.assign` |
| GET | `/departments/:id/agents/availability` | Agent presence + current load, for routing/assignment UI. **NOT BUILT, and the note that said "neither exists yet" is half stale**: `PresenceService` ships, Redis-backed with a TTL. What is missing is a BATCH presence read (`read()` is per-user, so a thirty-agent department is thirty round trips — `MGET` over the same key function is one) and a grouped open-ticket count, which nothing exposes. The shape is a **gateway-side join**: presence is connection state and lives in api-gateway, so this is gRPC to auth-service for the agent list, `MGET` against the gateway's own Redis, then gRPC to ticket-service for the counts, assembled in a controller — three hops on a routing screen, with a caching decision in it. | perm:`ticket.assign` |

### 1.6 Users — `/users`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/users` | List tenant users. Filters: `?departmentId=&roleId=&isLocked=&q=`. `isLocked` filters the **boolean**, which is authoritative — a user whose `locked_until` has passed but whom the sweep has not yet reached still reads as locked here, and that is correct rather than a lag to paper over. | perm:`user.read` |
| POST | `/users` ✎ | Admin-create a user directly. **Narrow purpose: seeding, migrations, and service accounts — not the fast path for adding a colleague.** Inviting is strictly safer for humans: an admin-chosen password must be transmitted out-of-band, and `is_email_verified` starts false and unproven. Accepts `sendInvitationEmail: true` to create the row and dispatch an invitation instead of a password, which is the recommended default for any real person. Seat-gated. **402 when no seat is free.** | perm:`user.create` |
| GET | `/users/:id` | Detail + roles + departments. **A deleted member of the caller's tenant is still read**, with `deletedAt` set, so their page can offer Restore; every change to them still 404s. | perm:`user.read` |
| PATCH | `/users/:id` ✎ | Update `full_name`, `phone_number`, `dob`, `gender`, `avatar_url`. | perm:`user.update` |
| DELETE | `/users/:id` ✎ | Soft delete (deactivate) + revoke all sessions. Blocked on self. | perm:`user.delete` |
| POST | `/users/:id/restore` ✎ | Reactivate. **402 when no seat is free**, counted in the same transaction as the restore. | perm:`user.delete` |
| POST | `/users/:id/lock` ✎ | `{ reason, lockedUntil? }` → `is_locked = true` + revoke sessions. **`lockedUntil` is optional and must be in the future**; omitting it means an indefinite lock, which is the existing behavior unchanged. `is_locked` stays the one boolean every read asks about — `locked_until` is an _expiry_, cleared by a lazy unlock on the login path and by an hourly sweep ([ADR 0027](./decisions/0027-lock-state-is-constrained-not-conventional.md)). The lock email states the end time in the recipient's timezone. | perm:`user.lock` |
| POST | `/users/:id/unlock` ✎ | `is_locked = false` **and `locked_until = NULL`** — clearing only the boolean would leave a stale expiry for a later re-lock to inherit. Grants no sessions back: unlocking permits signing in, it does not sign in. | perm:`user.lock` |
| POST | `/users/:id/2fa/reset` ✎ | Admin clears `two_factor_secret` + backup codes (lost-device recovery). | perm:`user.2fa.reset` |
| PUT | `/users/:id/departments` ✎ | Replace the full membership set; exactly one `is_primary` enforced (partial unique index, RDM Table 4). | perm:`department.member.assign` |
| PUT | `/users/:id/roles` ✎ | Replace the role set and recompute `roles.user_assigned` **in the same transaction** as the junction write. **Refused when it would demote the tenant's last active Org Admin** — demotion is the third way to remove an administrator, alongside delete and lock. Grant provenance goes to `audit_logs` (`USER_ROLES_UPDATED`, resource = the USER, metadata `{ before, after }` — grant and revoke are distinguishable from the diff, so there is no separate `ROLE_ASSIGNED`/`ROLE_REVOKED` pair), **not** to the join row — `user_roles` carries no columns beyond the two ids (RDM Tables 7–8), because a join row records the current state and an audit row records the act. Rejects a role from another tenant; admits global system roles. | perm:`user.role.assign` |
| GET | `/users/:id/permissions` | Flattened effective permission codes (role union). Same computation as the JWT claim — one shared function, or the two disagree the first time either changes. | perm:`user.read` |

> **No `GET /users/:id/roles` or `/departments` sub-resources.** `GET /users/:id` already returns `roleIds`, `roleNames` and `departmentIds` on `UserSummaryResponse`, so a separate round trip would return a strict subset of what the caller just fetched. The `PUT` counterparts exist because replacing a set is a genuinely different operation from reading one.

**Own profile** (`/users/me` — no `user.*` permission needed):

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/users/me` | Own profile + org + departments + effective permission codes, and `hasPassword` (false for an account that signs in only with Google; it can set one through `POST /auth/password/forgot`). **Implemented.** Also `organizationStatus`, in every organization status (§0.4). Also `isSuperAdmin`, which a client routes on (a Super Admin belongs to no organization). Also `organizationName`, readable in every organization status. | SELF |
| PATCH | `/users/me` | Update own profile fields (`fullName`, `dob`, `gender`). Explicitly **not** `avatarUrl` — that goes through the two rows below, never a direct field write, because writing it here would bypass the old-file cleanup and the confirm-time existence check — nor `email`/`phoneNumber` (the OTP flow), nor `isEmailVerified`/`isLocked`/roles/departments. **Implemented**, minus the `avatarUrl` field which was never actually wired to write it. | SELF |
| POST | `/users/me/avatar/upload-url` | Presign a direct-to-Firebase-Storage upload: `{ contentType, sizeBytes }` → `{ uploadUrl, objectPath, expiresAt }`. Image mime allowlist + 2MB cap enforced before signing. See [ADR 0024](./decisions/0024-one-upload-mechanism.md). The answer's `uploadMethod` says how to send the bytes: `PUT` to a real bucket's signed URL, `POST` to the Storage emulator in development. | SELF |
| POST | `/users/me/avatar/confirm` | `{ objectPath }` — confirms the upload landed, writes `users.avatar_url` (an object path, not a URL — RDM Table 3), audits, and emits the async delete of the **previous** avatar if one existed. | SELF |
| DELETE | `/users/me/avatar` | Clear `avatar_url` to `null`; emits the async delete of the object that was there. | SELF |
| ~~GET~~ | ~~`/users/me/tickets`~~ | **Not built — `GET /tickets` already is this.** Reads are not gated on `ticket.read.all`; ticket-service narrows to what the caller authored or is assigned, so an end user calling `GET /tickets` gets exactly their own. `?authorId=` — on the REST query DTO and the GraphQL args both — narrows it for an agent, who would otherwise see the queue. There is no caller this route serves and that one does not. | ~~SELF~~ |

> **Notifications moved.** The `/me/notifications*` endpoints previously listed here are **Domain E**, owned by `notification-service`, not `auth-service` — see **§4b**. They were relocated because the §8 ownership map routes by path prefix, so anything under `/users/*` resolves to `auth-service`; leaving them here silently assigned a whole domain's endpoints to the wrong service.
>
> The `/me` → `/users/me` prefix change is the same reconciliation that moved `GET /auth/me` → `GET /users/me`: one bootstrap surface, not three.

### 1.7 Roles, Permissions & RBAC — `/roles`, `/permissions`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/roles` | Tenant custom roles **+** global system roles (`organization_id IS NULL`). | perm:`role.read` |
| POST | `/roles` ✎ | Create a custom role; `(organization_id, name)` unique. | perm:`role.create` |
| GET | `/roles/:id` | Detail + attached permissions + `user_assigned`. | perm:`role.read` |
| PATCH | `/roles/:id` ✎ | Update `name`/`description`. **403** when `is_system_role = true`. | perm:`role.update` |
| DELETE | `/roles/:id` ✎ | Delete. **403** on system roles; **409** if `user_assigned > 0`. | perm:`role.delete` |
| PUT | `/roles/:id/permissions` ✎ | Replace the permission set in one transaction. Provenance to `audit_logs` (`ROLE_PERMISSIONS_UPDATED`); `role_permissions` holds no payload columns (RDM Tables 7–8). Subject to the same no-escalation rule as role assignment: an actor may not grant a permission they do not themselves hold. **A retired code is refused (400), and the role keeps what it had:** a role may still hold a code a later release retired ([ADR 0038](./decisions/0038-permissions-are-a-compile-time-artifact.md)), so the request carries only today's codes, and the web's role editor holds Save, saying which permission to untick, until the person removes it themselves. | perm:`role.permission.assign` |
| GET | `/permissions` | Full permission catalog, grouped by `target` prefix — drives the role editor UI and the console's new-global-role dialog. A Super Admin reads it too, past the permission check like every route, from one shared cache entry (the catalog doesn't depend on a tenant). | perm:`role.read` |
| ~~GET~~ | ~~`/roles/:id/users`~~ | **Not built, and will not be** — this is `GET /users?roleId=<id>`, which already has pagination, `?searchTerm=`, sorting and soft-delete handling. A second URL over the same query serves nobody: `role.read` is held by `ORG_ADMIN` alone, and `ORG_ADMIN` is `PERMISSION_CODES`, so every caller who could use this route already holds `user.read`. Revisit only if a custom role ever grants `role.read` without it. | — |
| POST | `/roles/:id/users` ✎ | Bulk-assign the role, leaving each user's other roles alone. **ADD semantics**, unlike `PUT /users/:id/roles`: a user who already holds it is a no-op, and `user_assigned` moves by the delta rather than the request size. All-or-nothing — an unknown or foreign user id fails the whole request. Applied through `setUserRoles` per user, so it inherits the tenant check, the no-escalation rule and the last-Org-Admin guard. Bounded by `MAX_ROLE_ASSIGNMENT_USERS`. | perm:`user.role.assign` |
| DELETE | `/roles/:id/users/:userId` ✎ | Revoke the role from one user. **404 when they do not hold it** — "already gone" and "I removed it" must not look alike in an audit trail. **Refused when it would demote the tenant's last active Org Admin**; this is the route that names that operation, and the guard lives on `setUserRoles` so this path cannot walk around it. | perm:`user.role.assign` |

`permissions` rows are seeded, not created at runtime — there is no `POST /permissions` for tenants (see `/platform/permissions`).

> **No `GET /roles/:id/permissions`.** `GET /roles/:id` already returns `permissionCodes` on `RoleResponse`. **Those codes, and the catalog's `code`, are published as strings, not as the permission enum:** either can be a retired code (the catalog marks it `isRetired`).
>
> The three role→user routes above are the **inverse direction** of `PUT /users/:id/roles` and are genuinely absent. Nothing is blocked without them — assigning from the user side covers every case — but "add 20 people to this role" currently costs 20 calls. Build them when the admin UI needs that affordance, not before.

### 1.8 Platform Super Admin — `/platform`

RDM §1.7: `organization_id IS NULL`, `is_super_admin = true`; audit rows written with `organization_id = NULL`.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/platform/organizations` | All tenants, filter by `status`. Each carries `planName`, `billedThroughStripe` and `statusChangedAt` (stamped by a database trigger on every status write; NULL for rows older than it). Also `planAssigned` (on a negotiated plan the platform assigned), `entitlementsPinned` and `aiModelTier` (`FAST`/`QUALITY`), on every platform organization response. | SUPER |
| POST | `/platform/organizations` ✎ | Onboard a tenant + its first Org Admin. **The admin gets a welcome email** with a set-password link that lives `INVITATION_TTL_DAYS`, like an invitation; setting the password through it marks the address verified, then they sign in. It's sent after the commit and never fails the create ("Forgot password" reaches the same page); a later "Forgot password" ends the welcome link. **A taken address or domain is a 409 naming it,** the same two sentences as the tenant's own edit. | SUPER |
| GET | `/platform/organizations/:id` | Tenant detail, with `usage`: seats (live members plus pending invitations, not `userCount`), storage and the AI allowance, each `{ used, limit, available, unavailableReason }`, composed as the tenant usage read is. A leg that fails is `READ_FAILED` and the rest still answers. | SUPER |
| PATCH | `/platform/organizations/:id` ✎ | Edit the name, address, domain and quotas (`max_agent_seats`, `max_storage_bytes`, `monthly_ai_token_budget`); the AI tier isn't editable here, since it comes from the plan. **These are entitlements the Stripe webhook writes** (RDM §1.15) — a manual edit here is an override that the next `customer.subscription.updated` will revert, **unless `entitlements_pinned` is set on the tenant**, in which case the writer records the event as `SKIPPED_PINNED` and leaves the grant alone. Correct for a support gesture; pin it if the gesture is meant to last. **`entitlementsPinned`** sets or clears the pin (absent leaves it): set, neither Stripe's events nor applying its plan change the limits; cleared, the next Stripe event writes the plan's grants back. | SUPER |
| POST | `/platform/organizations/:id/status` ✎ | Transition `status` (suspend past-due, freeze, reactivate) with a reason. Answers `revokedSessionCount` beside the organization: how many sessions the change ended. | SUPER |
| POST | `/platform/organizations/:id/plan` ✎ | **Assign a negotiated plan:** `{ planId, reason }`, `?dryRun=true` for the preview (the changes, `overLimitItems`, whether an AI allowance cut waits). Only a plan with no Stripe product and not Free (400 otherwise); refused while the organization has a Stripe subscription (409); 404 when offboarded. Sets the plan and writes its grants, without pinning: applying the plan later reaches it, and checkout and plan changes are refused for it (Billing reads `negotiated`). Over a limit still goes through. `reason` is required except on a dry run. Audited as `PLATFORM_PLAN_ASSIGNED` under the organization. | SUPER |
| DELETE | `/platform/organizations/:id/plan` ✎ | **Release an assigned organization to self-service:** `{ reason }`, `?dryRun=true`. Clears the plan and writes the free tier's grants, so it can buy through checkout. Only for an assigned organization, refused beside a Stripe subscription (409); a pin is left alone. Audited as `PLATFORM_PLAN_RELEASED`. | SUPER |
| POST | `/platform/organizations/:id/billing-cycle/reset` ✎ | Roll `billing_cycle_start` → resets AI metering. **Break-glass only once billing is live** — `billing_cycle_start` follows Stripe's `current_period_start` (RDM §1.15), so a manual roll desynchronizes the quota window from the invoice period _and_ silently grants a fresh budget, since the cycle epoch is inside the Redis quota key. Kept because it is genuinely needed to make a tenant whole after an incident; writes an audit row with a mandatory reason. | SUPER |
| DELETE | `/platform/organizations/:id` ✎ | Soft-delete/offboard a tenant. | SUPER |
| POST | `/platform/organizations/:id/restore` ✎ | Restore an offboarded tenant. | SUPER |
| GET | `/platform/users` | Cross-tenant user search (support escalations). | SUPER |
| GET | `/platform/roles` | Manage global system roles. | SUPER |
| POST | `/platform/roles` ✎ | Create a system role (`is_system_role = true`). | SUPER |
| ~~GET~~ | ~~`/platform/permissions`~~ | **Not built, and will not be.** `GET /permissions` already serves the catalog to every caller who could want it — `listPermissions()` takes no tenant context, and `PermissionGuard` returns early for a Super Admin, so `role.read` is not a barrier to one. The single thing a platform view could have shown is drift between `PERMISSION_CODES` and the table, and `is_retired` on the existing route shows it to the tenant admin who is actually looking at the editor. [ADR 0038](./decisions/0038-permissions-are-a-compile-time-artifact.md). | — |
| ~~POST~~ | ~~`/platform/permissions`~~ | **Not built, and never should be** — not a deferral. A permission is a union member, not a row: `@RequirePermission('x')` is a compile error unless `x` is in `PERMISSION_CODES`, so a runtime-created code could be required by no route, enforced by no guard, and granted by nothing — `assertGrantable` refuses it. It would appear in the role editor and do nothing, which is worse than absent. A new permission ships with a deploy. [ADR 0038](./decisions/0038-permissions-are-a-compile-time-artifact.md). | — |
| GET | `/platform/audit-logs` | **The platform's own trail:** the `organization_id IS NULL` entries (organizations created, updated, status changed, cycle reset, offboarded, restored; plans and global roles changed). An act on an organization is recorded with `resourceType: ORGANIZATION` and its id, so `?resourceType=ORGANIZATION&resourceId={id}` lists what the platform did to it. An organization's own trail isn't readable here. A plan applied is recorded once, under the plan. Each entry carries `actorName` and `resourceName` (people, organizations and plans, deleted ones included), null when they can't be read. **A plan edit's `metadata.changes`** lists what changed, one `{ field, from, to }` per field in the plan form's order (stored values: bytes, micro-dollars, the tier's name, a cleared product as null), prices last as `{ field: "prices", added, removed }`; a save that changes nothing writes no entry. | SUPER |
| GET | `/platform/audit-logs/actions` | Distinct `action` values across every tenant, for the filter dropdown — the cross-tenant sibling of `GET /audit-logs/actions`. | SUPER |
| GET | `/platform/plans` | **The plan catalog.** Entitlements moved out of a code constant into `subscription_plans`, so what a plan grants is editable without a deploy and the Stripe ids can differ per environment. Filters `deleted_at` and `is_active` unless asked otherwise. Each price carries `unitAmount` and `currency`. | SUPER |
| POST | `/platform/plans` ✎ | Create a plan. **Every grant is required** — a plan states every limit it grants, with no blanks, and one that does not differentiate on a dimension states the platform ceiling explicitly. A plan with no `stripe_product_id` is legal and useful: the negotiated agreement, assignable by us and invisible to self-service. **Each price's amount is read from Stripe on create** (never typed): 400 for a price Stripe doesn't know or one without a single amount (tiered, metered), **503** when Stripe is unreachable, so the catalog never holds a price without an amount. **A price belongs to one plan and to the plan's own Stripe product:** one already on a plan is 409 ("{price} is already on {plan}. A price can belong to one plan only."), one of another product 400, and a plan with no Stripe product takes no prices (400). | SUPER |
| GET | `/platform/plans/:id` | Plan detail, with its prices and its subscriber count. **That count is UNFILTERED** — it includes soft-deleted tenants, and deliberately: `DELETE /platform/plans/:id` reads the same number to refuse retiring a plan anything still points at, and an offboarded tenant can be restored, so filtering it would let a plan be retired out from under a tenant whose `plan_id` would then dangle. It said _"live subscriber count"_ here and never was one. `GET /platform/finance` answers the live question with its own count, because these are two questions rather than one number. | SUPER |
| PATCH | `/platform/plans/:id` ✎ | Edit the catalog row **and nothing else** — existing subscribers keep what they have until the apply below. A silent fan-out on save would rewrite two hundred tenants' entitlements from a form submit. Absent fields mean "leave it"; `clearStripeProductId` is the only way to turn a sold plan back into an assigned one. **Prices:** `addPrices` (`[{ stripePriceId, interval }]`, read from Stripe and checked as on create, against the product this request leaves the plan with) and `removePrices` (`[stripePriceId]`): removing a price an organization's live subscription is on is 409 (its next Stripe event would find no plan), and a price not on this plan is 400; a self-serve plan's last price may go, since retiring is the other step. The Stripe reads run first, then one transaction saves everything; two saves racing on one price get 409 from the unique index. | SUPER |
| DELETE | `/platform/plans/:id` ✎ | Retire a plan. **Refused while anyone is on it** (409) — deactivate instead, which takes it off the pricing page while its subscribers keep what they pay for. Soft-delete, recording who did it. | SUPER |
| POST | `/platform/plans/:id/apply` ✎ | **The explicit fan-out.** Writes the plan's grants onto every subscriber, skipping any tenant with `entitlements_pinned`, and emits `billing.entitlements_changed` per tenant exactly as the webhook path does. `?dryRun=true` writes nothing and returns the same per-subscriber projection the apply would act on — computed by the same pass, because a dry run derived from different code would be believed precisely when it was wrong. **A budget reduction is not applied here**: lowering a part-spent budget mid-cycle is retroactive in effect, so it waits for the cycle roll. Tenants already over a new limit are REPORTED, never enforced against — a limit gates admission, never tenure. **`evaluatedDimensions` names which limits the run actually checked**: a dimension absent from it was not evaluated and the counts say nothing about it, so a zero is never mistaken for a clean check. It is DYNAMIC — the gateway composes seats from auth with storage and document counts from ingestion, so a service that does not answer drops its dimensions from that run instead of reporting nobody affected. Each subscriber's over-limit lines also come as data, `overLimitItems: [{ dimension, inUse, allowed }]`, beside the strings (kept one release). **An AI allowance cut waits for the next cycle only beside a Stripe subscription;** without one nothing rolls a cycle, so the cut is written at once. | SUPER |
| GET | `/platform/metrics` | Platform-wide health: tenant count, MRR-ish usage, AI spend. | SUPER |
| GET | `/platform/finance` | **The finance snapshot**: plan mix, seats held per plan, the past-due population, and an estimated MRR. Not folded into `/platform/metrics`, which answers from auth's own tables and cannot fail — this has a Stripe-fed section that can, and merging them would let a Stripe outage take down the tenancy dashboard. **Revenue degrades with a reason** rather than failing the call: the other three sections are local and exact. `estimatedMrr` is read from an hourly snapshot, never fetched per request, and travels with `excludes` — discounts, trials and past-due are all outside it, and Stripe's own MRR applies discounts, so ours reads high for any tenant with one. **Subscribers here are LIVE tenants**, unlike the plan-detail count above. The revenue's `unavailableReason` values are spelled the American way ("normalize"); a snapshot stored with the old spelling is read as the new value. | SUPER |
| GET | `/platform/finance/events` | **The billing event series**, per UTC day and event type, from `billing_events` — new subscriptions, cancellations and failed payments. Entirely local, so it still answers while the snapshot's revenue section is degraded, which is when somebody looks. **Counts, never amounts**: Stripe retries an invoice up to four times and a retry that later succeeds leaves its failure row in place, so a sum over `amount_due` counts one unpaid invoice several times and counts money that was collected. `from` and `to` are required inclusive dates, capped at `MAX_FINANCE_RANGE_DAYS` — the table never shrinks. `observedEventTypes` names what actually arrived, because which types arrive at all is the Stripe endpoint's `enabled_events` and nothing in this repo configures it. **`currentlyOffboarded` is named for a state, not an event**: it reads `organizations.deleted_at`, which a restore CLEARS, so restoring a tenant removes it from every past range — as an event count that would be a series rewriting its own history, and a stable churn line needs the audit log, which lives in another service. | SUPER |
| GET | `/platform/jobs` | **Scheduled-job health.** Every job this build EXPECTS, with `lastSucceededAt`, duration, consecutive failures and a verdict of `healthy` / `stale` / `failing` / `never-ran`. Judged against the expected list rather than the rows returned, because a job that has never run has no row — which is exactly how seven uncalled jobs stayed invisible for two domains. Three-leg fan-out: the heartbeat table lives in each owning service's database. | SUPER |
| POST | `/platform/jobs/:name/run` | Runs a rollup now. A POST rather than a GET because it does work, and a GET is something a browser prefetch or an automatic retry can trigger with nobody asking. `ledger-daily` runs its whole scheduled sequence, the chunk-usage projection and the quality-flag writer included. **Takes a required `reason`.** A run and a backfill are recorded by the service that runs them (`PLATFORM_JOB_RUN`, `PLATFORM_JOB_BACKFILLED`, resource type `JOB`, no resource id; the job's name, reason, range, organization and counts in `metadata`). Both wait up to five minutes for the job, not the shared five seconds. | SUPER |
| POST | `/platform/jobs/:name/backfill` | Recomputes an explicit `from`..`to` range, with a **mandatory `reason`**. Safe to expose only because the jobs are idempotent and range-bounded ([ADR 0009](./decisions/0009-rollups-are-plain-tables.md)). Needed because a rollup bug fixed going forward leaves the wrong numbers in place permanently. An optional `organizationId` limits it to one organization; without it, every tenant. | SUPER |

### 1.9 Billing & Subscription — `/billing`, `/webhooks/stripe`

**Built** — every route below exists: the webhook, the subscription read, checkout, the portal, invoices, the tenant plan catalog and the plan-change endpoint. It changes the meaning of routes elsewhere (§1.8's quota edits and cycle reset), and Domain C's AI tier depends on it. Webhook idempotency is [ADR 0026](./decisions/0026-stripe-webhook-idempotency.md); the tables are RDM §1.15, Table 30 (`billing_events`) and Tables 40–41 (the plan catalog).

**The division of labor:** Stripe owns what a plan **costs** — prices, cards, invoices, renewals. This system owns what a plan **grants**: the catalog in `subscription_plans`, and the eight grant columns it copies onto `organizations` (seats, storage, AI budget, model tier, document size, attachment size, document count, analytics lookback). Two paths write those columns — the Stripe webhook, and `POST /billing/plan` for a self-service change — and `entitlements_pinned` stops the webhook overwriting a grant a Super Admin set by hand.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/billing/subscription` | Current plan, status, period, and the entitlements it granted. Reads Postgres, **not** Stripe — a dashboard that fans out to a third party on every load fails when they do. **Also, from the subscription events:** `currentPeriodEnd`, `cancelAtPeriodEnd` (canceled in the portal, ends at the period's end), the current `priceId` and its `interval`, and `negotiated` (entitlements pinned, so plan changes go through support). | perm:`organization.read` |
| POST | `/billing/checkout-session` ✎ | `{ priceId }` → a Stripe Checkout URL. Entitlements are **not** written here; they are written when the webhook confirms. A user who closes the tab mid-checkout must not end up upgraded. **Previewed before Stripe is touched, and refused for:** a plan that doesn't fit (the same 400 and `details.overLimit` as `POST /billing/plan`), an organization that already has a subscription (change the plan instead), a negotiated plan, and an unknown or retired price. | perm:`organization.update` |
| POST | `/billing/portal-session` ✎ | → a Stripe Customer Portal URL. Card updates and cancellation happen there rather than in bespoke UI, which is the main reason to use Stripe at all. **Plan changes do NOT**: `subscription_update` is disabled on the portal configuration, because a change made inside Stripe's UI reaches this system only after Stripe has applied it — too late to refuse one that would put the tenant over a limit. That routing is what `POST /billing/plan` exists for, and known-gaps #20 is what it costs. | perm:`organization.update` |
| GET | `/billing/plans` | The plans this workspace may move to: name, grants, and prices with their `interval`. **A different projection from the Super Admin catalog** — no `stripeProductId`, no subscriber count, no `deletedAt`. Filtered to plans that are undeleted, active AND carry at least one price, which is the same definition of _joinable_ the endpoint below refuses on: the Free plan is assigned rather than sold and has no price, so it is not offered. Each price carries `unitAmount` (the currency's smallest unit) and `currency`, stored by the plans seed beside the price id: a Stripe price's amount never changes, so the copy can't drift. | perm:`organization.read` |
| POST | `/billing/plan` ✎ | `{ planId, priceId }` → moves the subscription. **Four refusals before Stripe is touched** (no subscription, pinned entitlements, price/plan mismatch, retired plan), then the over-limit block. **The block is per-dimension, not a plan ordering**: only the dimensions the target NARROWS are checked, so an upgrade dials nothing. Seats come from auth's `seatsInUse` — the same count that refuses an invitation — and storage and document counts from ingestion's tenant-scoped usage read, composed at the gateway. A dimension that cannot be verified is a **503**, never an allow: a block that fails open is not a block. Entitlements are **not** written here; they are written when `customer.subscription.updated` arrives. Honors `Idempotency-Key` — `always_invoice` means a retry is a second proration invoice — and the local claim that stops an in-flight duplicate is released when the attempt settles, so a declined card can be retried and a tenant can move back to a plan they left. `creditIssued` is **three-valued**: `null` means Stripe's response did not say, because a downgrade credit does not reliably land on `latest_invoice`. Stripe being unreachable is a **503**, not a refusal. **A plan that doesn't fit is a 400 with `details.overLimit`:** `[{ dimension: SEATS \| STORAGE \| DOCUMENTS, inUse, allowed }]`. **The change applies only when its payment succeeds** (`payment_behavior: error_if_incomplete`): a declined card, or one needing the bank's confirmation, is a **402** "Your card was declined", and nothing moves. | perm:`organization.update` |
| GET | `/billing/invoices` | Invoice history, read live from Stripe on each call (not cached). The one place a live Stripe read is correct, because invoices are not mirrored. | perm:`organization.update` |
| POST | `/webhooks/stripe` | **Unauthenticated by design** — authenticated by Stripe's signature over the **raw** request body. The entitlement writer. | PUBLIC |

**Four things about the webhook route that break it silently if missed:**

- **It needs the raw body.** A global JSON body parser re-serializes the payload and the signature no longer verifies — the route must be registered with a raw-body parser _before_ the global one, and this is the single most common way this integration fails on first deploy.
- **It bypasses the §0.4 lifecycle gate.** The gate reads `organizations.status`, and this endpoint's job is to _write_ it. A `SUSPENDED_PAST_DUE` tenant whose payment succeeds must be able to receive the event that reactivates them, which a status gate would block.
- **It bypasses tenant scoping.** There is no JWT and no tenant context; the tenant is resolved from `stripe_customer_id`, and an unresolvable customer is stored with `organization_id = NULL` rather than dropped (RDM Table 30).
- **It is idempotent and order-guarded, not merely "handled."** `billing_events.stripe_event_id` UNIQUE for redelivery; `stripe_created_at` monotonic check for reordering. Both are load-bearing — see RDM §1.15 for what the second one prevents.

_Audit actions:_ `BILLING_SUBSCRIPTION_CHANGED`, `BILLING_ENTITLEMENTS_APPLIED`, `BILLING_WEBHOOK_FAILED`.

---

## 2. Domain B — Support Engine (`ticket-service`)

### 2.1 Tickets — `/tickets`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/tickets` | Queue view. Filters: `?status=&priority=&departmentId=&assigneeId=&authorId=&createdFrom=&createdTo=&q=`. Non-agents see only their own. | USER |
| POST | `/tickets` ✎ | Create a ticket directly (form submission path). Sets `source = WEB`. Emits `ticket.created`. **`authorId` raises it on behalf of someone else, and only an agent may** (a super admin, or `ticket.read.all` or `ticket.message.moderate`); anyone else naming another person gets 403, and nothing is written. **`attachments`** (`[{ objectPath, fileName }]`, from `POST /tickets/attachments/upload-url`) are **the opening's files**, written with the ticket, on no message. A path from `POST /tickets/attachments/confirm` is only bound: no storage call, its `confirmed_attachments` row consumed in the insert's transaction, so a file joins exactly one write. A `pending/` path (an older app, inbound mail) is still confirmed here, all at once, every name checked first so a bad name consumes no upload. Over the per-message limit is refused; a path that won't confirm, or a file another write already took, is skipped and named in **`skippedAttachments`**, beside the ticket's own fields, and the ticket is still created; two writes racing for one file leave the loser with 400 "A file was already sent with another message!". **`clientRequestId`** (UUID v4, optional) makes the create safe to retry: the question is claimed before any file is confirmed, so a retry after the create returns that ticket with its files, and a retry while the first is still running waits up to 4 s, then gets 409 "This question is still being sent!". A claim left unfinished for 2 minutes is taken over; claims are deleted after a day. | perm:`ticket.create` |
| POST | `/tickets/attachments/upload-url` | **The presign for a ticket that doesn't exist yet:** `{ fileName, fileSizeBytes, mimeType }` → `{ uploadUrl, uploadMethod, objectPath, expiresAt }`. The upload belongs to the caller (the `TICKET_OPENING` purpose, under their own path, not a ticket's) and only they can bind it, through `POST /tickets` or `POST /chat/conversations`. The client confirms it as soon as the upload ends, with `POST /tickets/attachments/confirm`, and sends the path that returns. The tenant's size limit is checked here; the count, at create. | USER |
| POST | `/tickets/attachments/confirm` | **Confirm a file the moment its upload ends:** `{ objectPath }` (the presign's path) → `{ objectPath, sizeBytes, contentType }`. Every storage check and the move out of `pending/` run now, while the person is still writing, and a `.docx` or `.xlsx` file's text is extracted now; the file is kept as a `confirmed_attachments` row, and the returned `objectPath` is what the write sends. Asked again for the same upload, it answers the same file. 404 if the upload isn't the caller's, was already consumed, or has another purpose; 400 for an empty path. Serves an opening's file and a message's file alike. A confirmed file not sent within 24 hours is deleted by `TICKET_HOURLY`. 200. | USER |
| GET | `/tickets/:id` | Full detail: ticket + author + current_assignee + current_department + status + `ai_summaries` + attachment counts. **Every ticket, here and in lists, carries `attachments`: the opening's files** (empty when none). An opening file has `ticketId` and a null `messageId`; a message's file the reverse. **`openingFilesDeletableUntil`**, for this caller only: until when they may delete the opening's files (the author of a ticket they raised, inside `MESSAGE_EDIT_WINDOW_MINUTES` of its creation); absent otherwise, a moderator included. A soft-deleted ticket is still readable, with its messages, status history and assignments, by a caller holding `ticket.delete` (the permission that restores it); it takes no writes until restored, and anyone else gets 404. | USER / perm:`ticket.read.all` |
| PATCH | `/tickets/:id` | Update `title`, `description`, `priority`. **Never `status`** — that moves through the state machine and nowhere else. Priority is here rather than on a route of its own precisely because it has no machine: any value to any value, so there is no transition to validate and no 409 to raise. | perm:`ticket.update` |
| DELETE | `/tickets/:id` ✎ | Soft delete. | perm:`ticket.delete` |
| POST | `/tickets/:id/restore` ✎ | Undo soft delete. | perm:`ticket.delete` |
| GET | `/tickets/by-number/:ticketNumber` | Lookup by human-friendly `ticket_number` (e.g. `#1042`). | USER |
| POST | `/tickets/:id/status` | State-machine transition over `NEW → OPEN → PENDING_AGENT → ESCALATED`. Illegal transitions ⇒ **409**. **`RESOLVED` and `CLOSED` are refused here (400, naming the route to use)**: they carry `ticket.resolve` on `/resolve` and `/close`, and this route carries `ticket.update` — accepting them would be a way around the stronger right for anyone holding the weaker one. | perm:`ticket.update` |
| ~~POST~~ | ~~`/tickets/:id/priority`~~ | **Not built — `PATCH /tickets/:id` already carries `priority`**, same permission and same effect. Status is its own route because it is a state machine with illegal transitions and a 409; priority has no such machine, which is exactly why it belongs in the general update. Bulk priority is `POST /tickets/bulk/priority`. | ~~perm:`ticket.update`~~ |
| POST | `/tickets/:id/assign` ✎ | Set `assignee_id` (+ optional `department_id`). Emits `ticket.assigned` → notification. | perm:`ticket.assign` |
| POST | `/tickets/:id/assign/self` ✎ | Agent claims the ticket from a queue. | perm:`ticket.assign.self` |
| DELETE | `/tickets/:id/assign` ✎ | Unassign back to the department queue. | perm:`ticket.assign` |
| POST | `/tickets/:id/escalate` ✎ | Tier 1 → Tier 2. Sets `status = ESCALATED` + `escalated_at`, routes to a department, and triggers AI summary generation (RDM §1.3). One-click escalation from chat. Optional body `{ reason? }`, recorded on the status history — the `/chat` alias sends none, and stays a literal alias. | USER |
| POST | `/tickets/:id/resolve` | Mark resolved. Stamps `resolved_at`. **The only route to `RESOLVED`** — `POST /:id/status` refuses it, because this permission is stronger than that route's. Optional body `{ reason? }`, recorded on the status history. | perm:`ticket.resolve` |
| POST | `/tickets/:id/reopen` | `RESOLVED`/`CLOSED` → `OPEN`, clears `resolved_at` and KEEPS `escalated_at`. Optional body `{ reason? }`, recorded on the status history. | perm:`ticket.update` |
| POST | `/tickets/:id/close` | Final close. **The only route to `CLOSED`**, same reason as `/resolve`. Optional body `{ reason? }`. Permission corrected from `ticket.update` to match the code, which has required `ticket.resolve` since the route was built — closing and resolving are one right. | perm:`ticket.resolve` |
| GET | `/tickets/:id/history` | **STATUS history**, oldest first, from `ticket_status_changes` — written inside the status transaction, so it has no holes. Not from `audit_logs`, which is read behind an admin permission ([ADR 0040](./decisions/0040-ticket-status-history-is-a-table-not-a-trail.md)). ADR 0040's other argument — that the trail was at-most-once — was overtaken by [ADR 0041](./decisions/0041-durable-subjects-are-the-ones-with-nothing-to-reconcile-against.md), which made `audit.record` durable; the permission boundary settled it independently and still does. Reassignments are at `GET /tickets/:id/assignments`; merging the two would be one list with two shapes. Unpaginated. | USER |
| GET | `/tickets/:id/similar` | Past resolved tickets with similar content — agent co-pilot (product §6.3). Backed by `rag-service` over ticket embeddings. | perm:`ticket.read.all` |
| POST | `/tickets/bulk/status` | Bulk status change over `{ ticketIds[], status, reason? }`. Per-item result; `RESOLVED` and `CLOSED` are refused for the whole request — see `POST /tickets/:id/status`. Capped at `MAX_BULK_TICKET_IDS`. | perm:`ticket.update` |
| POST | `/tickets/bulk/priority` | Bulk priority change over `{ ticketIds[], priority }`. Per-item result, same cap. No `reason`: priority has no state machine, so there is nothing to justify against. | perm:`ticket.update` |
| ~~POST~~ | ~~`/tickets/bulk/assignee`~~ | **Not built, and not a fourth row of this shape.** Which permission applies is decided per ticket — assigning a held ticket is a _reassignment_ (`ticket.reassign`), an unheld one is `ticket.assign`, and a self-claim is `ticket.assign.self` — so no static guard is correct for a mixed list. And `AssignTicketRequest.department_id` is required while `{ ticketIds[] }` carries one department for the batch: sending the caller's own would move tickets between departments as a side effect of assigning them. Use `POST /tickets/:id/assign` per ticket. | — |
| POST | `/tickets/export` | **CSV only**, async: `202` with an export id, then `GET /tickets/export/:id` for the signed URL. `xlsx` is not a permitted `StoragePurpose.EXPORT` type and adding it means a library, a content-signature entry and a streaming story worse than CSV's — a spreadsheet opens a CSV. **POST, not GET**: a GET that writes is one a browser prefetch, a link preview or an automatic retry can trigger, each producing another file. Bounded by `MAX_EXPORT_SPAN_DAYS` and `MAX_EXPORT_ROWS`. **The range is days** (`YYYY-MM-DD`, published as that pattern); a value with a time on it is a 400, and on the Java gateway a day that doesn't exist (`2026-02-30`) too. | perm:`ticket.export` |
| GET | `/tickets/export/:id` | Poll for the file. Another tenant's id answers **404, never 403** — a 403 confirms the id exists. | perm:`ticket.export` |

### 2.2 Ticket Messages — `/tickets/:id/messages`

The unified Tier 1 + Tier 2 timeline (RDM §1.3).

**Who may post: the ticket's author or its current assignee, and nobody on a `CLOSED` ticket.** That covers replies and internal notes alike. `ticket.read.all` lets an agent read any ticket, not reply to it as the support team. ticket-service enforces it (`PERMISSION_DENIED`, or `FAILED_PRECONDITION` when closed), and the socket's `message:send` checks the same rule first, so its refusal arrives in the ack. Edits and redactions aren't new posts and follow their own rows below.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/tickets/:ticketId/messages` | The thread, oldest first by default, with the standard list parameters (§0.3) and `?searchTerm=` over `content`. `is_internal_note = true` rows are **stripped** for non-agents. Each AI message carries its `answerStatus` and its `citations` — stored on the row, so they survive a reload rather than living only in the `ai:stream:done` frame. **`citations` is `null` for a human message** (and for an AI message written before citations were stored), and `[]` for an AI answer that cited nothing. | USER |
| POST | `/tickets/:ticketId/messages` ✎ | Post a message. `{ content, isInternalNote?, invokeAi?, generatedFromId?, clientMessageId? }`. **`clientMessageId`** is a UUID the client makes for the message: posting the same id again answers the stored message, creates nothing and asks the assistant nothing more, so a retry after a lost reply is safe (`POST /chat/conversations/:id/messages` takes it too). `isInternalNote` with `invokeAi` is a 400: the answer is posted to the thread, so an internal note can't ask for one (the socket's `message:send` refuses the pair the same way). **`generatedFromId`** references the `ai_generations` row a co-pilot draft came from; the service diffs `content` against the stored draft and sets that row's `outcome` to `ACCEPTED` (verbatim) / `EDITED` (changed). Without it, draft acceptance rate is uncomputable — see §4. With `invokeAi` the call returns once the message is stored, never waiting for the answer; the gateway streams the LLM answer over WebSocket and persists it as a second message with `is_ai_generated = true`, `model_name`, `prompt_tokens`, `completion_tokens`. | USER |
| ~~GET~~ | ~~`/tickets/:ticketId/messages/:messageId`~~ | **Not built, deliberately.** `GET .../messages` already returns attachments and citations, so this is a strict subset of what the caller has. The deep-link case is a client concern: it must fetch the page containing the message to render the surrounding thread anyway, and a single message with no context is not a screen. Revisit if a notification ever deep-links into a thread too large to page to. | ~~USER~~ |
| PATCH | `/tickets/:ticketId/messages/:messageId` | Edit own message inside a short window; internal notes editable by agents. Each message's `editableUntil` says until when **this caller** may edit it: the sender until `MESSAGE_EDIT_WINDOW_MINUTES` (15) after posting; a moderator, an internal note with no window (a far-future instant); anyone else, and every redacted or AI message, `null`. | SELF / perm:`ticket.message.moderate` |
| DELETE | `/tickets/:ticketId/messages/:messageId` | Redact a message (content replaced, row retained for the audit timeline). | perm:`ticket.message.moderate` |
| POST | `/tickets/:ticketId/messages/attachments/upload-url` | **The same presign, for a message that does not exist yet** — this is what makes a _first-turn_ attachment readable. Its `:messageId` sibling below can only be called after posting, while `invokeAi` runs _during_ the post, so the screenshot landed a moment after the answer that needed it. The object paths returned here are confirmed at upload with `POST /tickets/attachments/confirm` and handed to `POST /tickets/:id/messages` in `attachments`, which binds each in the message's own transaction with no storage call (a `pending/` path is still confirmed at send). A file another write already took is skipped, or, in a race, refuses the message with 400. No cap is checked here because there is no message to count against — create enforces it over the list it is given. The answer's `uploadMethod` says how to send the bytes: `PUT` to a real bucket's signed URL, `POST` to the Storage emulator in development. | USER |
| POST | `/tickets/:ticketId/messages/:messageId/attachments/upload-url` | Presign a direct-to-Firebase-Storage upload: `{ contentType, sizeBytes }` → `{ uploadUrl, objectPath, expiresAt }`. Enforces the per-message attachment count cap **before** signing — a caller already at the cap never receives a usable URL. See [ADR 0024](./decisions/0024-one-upload-mechanism.md). The answer's `uploadMethod` says how to send the bytes: `PUT` to a real bucket's signed URL, `POST` to the Storage emulator in development. | USER |
| POST | `/tickets/:ticketId/messages/:messageId/attachments/confirm` | `{ objectPath }` — confirms and writes the `message_attachments` row. **Also where text extraction runs**, once, for the two parse-eligible types (`docx`, `xlsx`): the markdown lands in `message_attachments.extracted_text` and the AI path later sends _that_ as a text part instead of downloading the file. Extraction failing is not confirm failing — the column stays NULL and the attachment is simply skipped by the model. | USER |
| GET | `/tickets/:ticketId/messages/:messageId/attachments` | List attachments. | USER |
| GET | `/attachments/:id/download` | Short-lived pre-signed Firebase Storage URL (302 or `{ url, expiresAt }`). Tenant + ticket ACL re-checked **before** the signing call, not delegated to it. A message's file or an opening's: the ticket is reached through either. | USER |
| DELETE | `/attachments/:id` | Remove an attachment (hard delete — no independent soft-delete story for attachments) and emit the async delete of its object. **Who may is decided in ticket-service, not on the route:** a message's file by its sender while the message is still theirs to edit (`editableUntil`); an opening's file by the ticket's author while `openingFilesDeletableUntil` holds, only when they raised it themselves; anyone with `ticket.message.moderate`, always. Anyone else gets 403. | USER / perm:`ticket.message.moderate` |
| POST | `/tickets/:ticketId/read` | Mark the thread read up to a message. Body `{ readAt? }` — the `createdAt` of the newest message the client RENDERED, clamped server-side to `now()`. Omitting it lets the server stamp its own clock, which marks read anything that arrived between the render and the request. Writes `ticket_read_states`, a per-user watermark. The badge itself is `unreadCount` on `GET /tickets`, so a queue screen costs no extra request. | USER |

### 2.3 AI Co-Pilot — `/tickets/:id/ai`

Gateway → `ticket-service` → `rag-service` over gRPC. All cost-metered against `ai_generations` (RDM Table 29).

**Generated text is GitHub-flavored Markdown, by contract** ([ai-output-contract.md](./reference/ai-output-contract.md)) — not by habit. Models emit markdown anyway, which is a property of the model rather than of the system: a version change, a tier change or a prompt edit can silently return plain text into a renderer expecting structure, and nothing fails. The prompt now states the format, and tests assert it. **Clients must render markdown with raw HTML disabled** — the text is generated from tenant-uploaded documents, so a document containing markup can reach the renderer through an answer.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/tickets/:id/ai/summary` | Current `ai_summaries` row: `summary_text`, `suggested_action`, `confidence_score`, `model_name`. | perm:`ticket.read.all` |
| POST | `/tickets/:id/ai/summary` ✎ | (Re)generate the summary — upserts the 1:1 `ai_summaries` row. Auto-invoked on escalate. | perm:`ticket.ai.use` |
| POST | `/tickets/:id/ai/draft` | Generate a reply draft from thread + retrieved knowledge. Returns `{ content, modelName, promptTokens, completionTokens, generationId, citations }`; **does not** persist a message — the agent edits and sends, which is the product's whole human-approves promise. The draft _is_ written to `ai_generations` (RDM Table 29) with its `content`, and `generationId` is what the client passes back as `generatedFromId` when it posts. | perm:`ticket.ai.use` |
| POST | `/tickets/:id/ai/suggestions` | The co-pilot sidebar: AI-suggested next steps (`nextSteps`) plus knowledge-base articles for the ticket's subject (`articles`). **No past resolutions** — a ticket corpus is a threat-model change, not a queue (see `rag.proto`). **At the AI cap this is a `200`, not a `402`**: `nextSteps` is empty, `articles` come from keyword search, and `degraded` is `LEXICAL_ONLY` — read it before rendering an empty list, or "allowance used" displays as "nothing to suggest". | perm:`ticket.ai.use` |
| POST | `/tickets/:id/ai/classify` | Suggest `priority` and `department_id` for auto-routing (product §6.2). Department IS the category/taxonomy. | perm:`ticket.ai.use` |

### 2.3b Ticket Assignment & Reassignment — `/tickets/:id/assign*`

Manage ticket ownership and department routing with full audit trail.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/tickets/:id/assign` ✎ | Assign ticket to an agent. `{ assigneeId, departmentId?, reason? }`. Creates a `ticket_assignments` row. Emits `ticket.assigned` → notifications. | perm:`ticket.assign` |
| POST | `/tickets/:id/assign/self` ✎ | Agent claims the ticket from their queue (convenience method). | perm:`ticket.assign.self` |
| DELETE | `/tickets/:id/assign` ✎ | Unassign ticket (back to department queue). Sets `current_assignee_id = NULL` and `unassigned_at = NOW()`. | perm:`ticket.assign` |
| POST | `/tickets/:id/reassign` ✎ | Reassign to a different agent/department. `{ assigneeId, departmentId, reason: ESCALATION \| SKILL_MISMATCH \| WORKLOAD_BALANCE \| REASSIGNMENT }`. Closes prior assignment, creates new one. Emits `ticket.reassigned` → audit + notification. | perm:`ticket.reassign` |
| GET | `/tickets/:id/assignments` | Assignment history: full lifecycle of who held ticket, when, which department, why. Returns array of `{ assigneeId, departmentId, assignedAt, unassignedAt, reason, isCurrent }`. | perm:`ticket.read.all` |

_Audit actions:_ `TICKET_ASSIGNED`, `TICKET_REASSIGNED`, `TICKET_UNASSIGNED`.

### 2.4 Self-Service Chat (Tier 1) — `/chat`

Thin end-user surface over the same `tickets` + `ticket_messages` tables — a lightweight ticket is created or reused (RDM §1.3).

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/chat/conversations` | Start a Tier 1 conversation → creates a `NEW` ticket. Takes `attachments` and `clientRequestId` and answers `skippedAttachments` as `POST /tickets` does; the files are bound before the answer is asked for, and the first answer reads them. Ask sends one `clientRequestId` per question and retries a send that got no answer (a network error, a 5xx or the 409) three times over about 15 s; past that it says the question is still being sent and will appear in My requests. **The opening answer is claimed once** (`tickets.opening_answer_requested_at`, a conditional update), so a retried `AnswerOpening` never starts a second generation; an opening answer that never started shows as "couldn't be reached", with a person on offer. **The opening question is answered:** the gateway asks ticket-service to answer it (`AnswerOpening`), acknowledged at once and answered in the background as an AI message (not streamed), or, at the AI budget cap, the ticket escalates as a streamed answer at the cap does. Every AI transcript leads with the ticket's description as the first user turn. A refused answer doesn't undo the conversation. **A failed answer hands over to a person:** an AI message says the assistant couldn't answer and a person will reply, and the ticket escalates with the reason "Escalated automatically: the assistant could not answer the opening question". The same happens when rag-service isn't configured. | USER |
| GET | `/chat/conversations` | List own conversations. | USER |
| GET | `/chat/conversations/:id` | One of the caller's own conversations — **the ticket itself** (status, timestamps, assignee), not its messages. The thread, with each AI answer's citations, is `GET /chat/conversations/:id/messages`. | USER |
| GET | `/chat/conversations/:id/messages` | The caller's **own** messages in the conversation. `source=CHAT` is forced and `authorId` is pinned to the caller rather than left to ticket-service's visibility filter — the filter alone would show an agent holding `ticket.read.all` every chat in the tenant, which is correct for the queue view at `/tickets` and wrong for "my conversations", which is what this path means. AI answers carry their stored `citations`, the same shape as `ai:stream:done`. | USER |
| POST | `/chat/conversations/:id/messages` | Ask a question. Streams the RAG answer over WebSocket; falls back to a buffered JSON response when the client sets `Accept: application/json`. The answer is **Markdown by contract** (§2.3). | USER |
| POST | `/chat/conversations/:id/escalate` | One-click hand-off to a human — alias of `POST /tickets/:id/escalate`. | USER |
| ~~GET~~ | ~~`/chat/suggestions`~~ | **Not built — one row conflating two features.** Split below. Naming them together implied the harder one was a `GET` away. | ~~USER~~ |
| GET | `/chat/suggestions` (suggested) | A CURATED starter list for the empty state — a `String[]` on organization settings, edited where the rest of the tenant's AI settings are. Cheap, and waiting on a screen that renders it. | USER |
| GET | `/chat/suggestions` (popular) | **A project, not a route.** A conversation IS a ticket, so the questions are `ticket_messages` rows, and "popular" over free text is not an aggregate: two people asking the same thing write two strings and `GROUP BY content` returns one row each. It needs normalization and clustering with its own storage. The precedent is `/analytics/knowledge-gaps`, which counts EMPTY RETRIEVALS rather than question text for exactly this reason. Deriving them from document titles is rejected separately: a title is not a question, and an empty state offering _"Q4 Expense Policy v3 (final).pdf"_ teaches users that the assistant wants filenames. | USER |

### 2.5 AI Feedback — `/feedback`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/messages/:messageId/feedback` | Thumbs up/down on an AI answer → `ai_response_feedbacks` (`rating ∈ {1,-1}`, `feedback_text?`, `citation_accurate?`). One row per (message, user) — upsert. | USER |
| GET | `/messages/:messageId/feedback` | Own feedback on that message, or `null` — 200 either way, because a client asks this per rendered AI message and "not rated" is the ordinary answer. **Not redundant with `GET /feedback`**, which filters only on `rating`/`citationAccurate`/date and is gated on `analytics.read`: the caller who wants this cannot reach it there. | USER |
| DELETE | `/messages/:messageId/feedback` | Withdraw feedback. | SELF |
| GET | `/feedback` | Tenant feedback stream for quality review; filters `?rating=&citationAccurate=&from=&to=`. `rating` is `1` or `-1`. Each entry carries `ticketId` and `ticketNumber`, joined through the rated message. A `from`..`to` longer than `analyticsRangeDays` is a 400, as on the other analytics reads. | perm:`analytics.read` |

### 2.6 Audit Logs — `/audit-logs`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/audit-logs` | Tenant-scoped immutable trail. Filters `?action=&userId=&from=&to=`. Each entry carries `actorName` and `resourceName` (for users, departments, roles, invitations by address, the organization and plans; null for other resource types), deleted ones included, never another tenant's. | perm:`audit.read` |
| ~~GET~~ | ~~`/audit-logs/:id`~~ | **Not built.** The justification was "single entry **incl. the JSONB `metadata` snapshot**", which implies the list omits it — it does not: ticket-service sends `metadata: JSON.stringify(log.metadata ?? {})` on every row and the gateway parses it whole through `parseAuditMetadata`, with no truncation anywhere. So this would return one row of exactly what `GET /audit-logs` already returns, behind the same permission. The clause is kept rather than deleted because it is what made the route look necessary. | ~~perm:`audit.read`~~ |
| GET | `/audit-logs/actions` | Distinct `action` values, for filter dropdowns. | perm:`audit.read` |
| POST | `/audit-logs/export` | Compliance export, **CSV**. `audit_logs.metadata` is nested, so it's written as one JSON cell: nothing is lost, and a reader that needs the details parses that cell. **POST, not GET**, and `202` + poll, as above. **The range is days** (`YYYY-MM-DD`, published as that pattern); a value with a time on it is a 400, and on the Java gateway a day that doesn't exist (`2026-02-30`) too. | perm:`audit.export` |
| GET | `/audit-logs/export/:id` | Poll for the file. Another tenant's id answers **404, never 403** — a 403 confirms the id exists. | perm:`audit.export` |
| POST | `/client-errors` | **A browser error report,** signed in or out. Capped at 8 KB (413), 10 a minute per address (429). Writes one WARN line as JSON (`"event":"client_error"`: the message, the stack truncated, the page path **without its query or fragment**, the user agent, the build id, and the user and organization ids when signed in) and counts `client_errors_total{kind}`. **Stores nothing.** Answers 204. | PUBLIC |

No `POST`/`PATCH`/`DELETE` — `audit_logs` is append-only and written internally via NATS.

---

## 3. Domain C — Knowledge & RAG (`ingestion-service` + `rag-service`)

### 3.1 Documents — `/documents`

> **Built.** Documents are stored in Firebase Storage through `storage-service`, using the one upload mechanism every file in this system uses — presign, `PUT` straight to the bucket, then confirm ([ADR 0024](./decisions/0024-one-upload-mechanism.md)); file bytes never pass through an application server. **The upload policy is not a second list.** `storage-service`'s `DOCUMENT` purpose reads `ALLOWED_DOCUMENT_MIME_TYPES` and `MAX_DOCUMENT_BYTES` from `@synapsedesk/contracts` — the same two constants the gateway validates `POST /documents/presign` against — so the service that signs the URL and the route that asks for it cannot disagree about what is accepted. Change the types or the size cap in `@synapsedesk/contracts`, and both follow.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/documents` | List documents visible to the caller (org-wide **∪** their departments' via `department_documents`). Filters `?status=&departmentId=&fileType=&q=`. | USER |
| POST | `/documents/presign` | `{ contentType, sizeBytes, fileName, replaceDocumentId? }` → `storage-service.PresignUpload(purpose: DOCUMENT)` → `{ uploadUrl, objectPath, expiresAt }`. **Storage-quota gated here**, before signing — `organizations.max_storage_bytes` vs every document's live file plus its pending replacement (`file_size_bytes + pending_file_size_bytes`), so a tenant over quota never receives a usable upload URL. **`replaceDocumentId` marks a replace:** the document count isn't increased, and that document's pending file isn't counted (the live file is, until the swap). The id is checked as a read: same tenant, visible to the caller, and the caller holds `document.update`; anything else answers the 404 of a missing document. **A plan limit answers 402, not 429:** storage full, or the plan's document count reached, each with its own message (the `[http:402]` marker, so both gateways map it). The rate limit stays 429. `sizeBytes` is capped at `MAX_DOCUMENT_BYTES` = **100 MB** (raised from 25 MB). `contentType` must be one of **four**: `pdf`, `docx`, `md`, `txt` — `.doc` was removed from the document pipeline, because a genuine Word 97-2003 file is an OLE compound file rather than a zip and the parser fails on it with a bare error that costs three retries to reach a message about zip files. It stays storable as a ticket _attachment_, where nothing parses it. The answer's `uploadMethod` says how to send the bytes: `PUT` to a real bucket's signed URL, `POST` to the Storage emulator in development. | perm:`document.create` |
| POST | `/documents/confirm` ✎ | `{ objectPath, title, isOrganizationWide, departmentIds[] }` → `ConfirmUpload` (verifies the object landed and its bytes match the declared type) → **re-runs the count and storage checks** with the size storage confirmed (402 if either refuses, and the uploaded object is superseded, so a presign made as a replace can't be confirmed as a new document past the limits) → creates the `documents` row with `status = PENDING` and `file_url = objectPath` → enqueues the BullMQ ingestion job. **The row is created here, not at presign** — a presigned upload the client abandons must not leave a `documents` row pointing at an object that never arrived. | perm:`document.create` |
| GET | `/documents/:id` | Metadata + ingestion status + linked departments + chunk count (the live version's). **`latestJob`** (`{ status, waitingReason, errorCode }`, null with no job) is the newest ingestion job, on this read and on every list row: what says a document is updating, or that an update failed, since a document with a live version stays `INDEXED` through both. | USER |
| PATCH | `/documents/:id` ✎ | Update `title`, `is_organization_wide`. | perm:`document.update` |
| DELETE | `/documents/:id` ✎ | Soft delete — drops it from RAG context while preserving historical citations (RDM §1.6). | perm:`document.delete` |
| POST | `/documents/:id/restore` ✎ | Restore + re-add to the retrievable set. | perm:`document.delete` |
| GET | `/documents/:id/download` | Short-lived signed URL via `GetSignedReadUrls`. Visibility (org-wide ∪ caller's departments) re-checked **before** the storage call, never delegated to it — same discipline as `GET /attachments/:id/download`. A `text/*` file is signed with `responseDisposition: attachment`, so it downloads rather than opening. | USER |
| POST | `/documents/:id/replace` | Same presign/confirm pair against the existing document id → the confirm writes the new object to the four `pending_file_*` columns and leaves `file_url`, the old file and the flags alone; then re-chunk and re-embed **beside the live version** and swap at the end. **The swap** moves the pending file into `file_url` in the same transaction that makes the new chunks live, and only then emits `storage.object.superseded` (`REPLACED`) for the old file. A failed or canceled update keeps both files, so Retry processes the new one again; replacing once more supersedes the earlier pending file. A replace while an update is running is refused. **The document keeps answering from its live version throughout**, stays `INDEXED`, and keeps doing so if the update fails (`latestJob` says it did); `chunkCount` in the answer is the live version's, and Download serves the live file. Open flags resolve as `DOCUMENT_REPLACED` at the swap. 202. | perm:`document.update` |
| POST | `/documents/:id/reindex` | Re-run ingestion without a new file (model or chunking-strategy change). `INDEXED` only — a document whose ingestion FAILED goes through `POST /ingestion-jobs/:id/retry`, so the two preconditions are complements. Creates a new job row and returns it; 202. The document stays `INDEXED` and answers from its live version until the new one is swapped in. Open flags are LEFT OPEN, because the file has not changed. | perm:`document.reindex` |
| GET | `/documents/:id/departments` | Departments scoped to this document. | perm:`document.read` |
| PUT | `/documents/:id/departments` ✎ | Replace `department_documents` links. Ignored while `is_organization_wide = true` (**409** to make the conflict explicit). | perm:`document.share` |
| GET | `/documents/:id/chunks` | Paginated `document_chunks`: `chunk_index`, `content_text`, `page_number`, `token_count`. Powers citation preview. **Its own query:** `page`, `limit`, `sortBy` (`chunkIndex` only, the default) and `sortOrder` (ascending by default), so no query reads in reading order. None of the document list's filters. | perm:`document.read` |
| GET | `/documents/:id/chunks/:chunkId` | Single chunk (citation deep-link target). | USER |
| GET | `/documents/storage` | Storage usage breakdown vs `max_storage_bytes`. | perm:`document.read` |

### 3.1b Document Quality Flags — `/documents/flags`

Knowledge Manager dashboard for content quality signals and conflict detection (product §6.4).

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/documents/flags` | List quality flags. Filters: `?type=&severity=&includeResolved=false&documentId=`. Type values: `OUTDATED\|UNRETRIEVED\|UNCITED\|LOW_CONFIDENCE\|NEGATIVE_FEEDBACK\|CONFLICTING\|PAGES_NOT_INDEXED`. Every type has a detector: `PAGES_NOT_INDEXED` at indexing, `CONFLICTING` after each new version and nightly for unchecked documents, the rest in the daily writer (RDM Table 27). Only `CONFLICTING` carries `confidenceScore` and `relatedDocumentId`, and only while every reader of the flagged document can open the related one ([ADR 0052](./decisions/0052-a-conflict-flag-never-names-a-document-its-readers-cannot-open.md)). | perm:`document.read` |
| GET | `/documents/flags/:id` | Flag detail + related document/chunk + detection context. | perm:`document.read` |
| POST | `/documents/flags/:id/dismiss` ✎ | Resolve as `DISMISSED`: marks the flag resolved and prevents re-flagging with the same type for `DISMISSAL_SUPPRESSION_DAYS` (30). Requires a comment (reason). | perm:`document.update` |
| POST | `/documents/flags/:id/fixed` ✎ | Resolve as `FIXED`: document has been corrected. Suppresses **nothing** — a detector that finds it again is reporting that the fix did not work. | perm:`document.update` |
| POST | `/documents/flags/:id/replaced` ✎ | Resolve as `DOCUMENT_REPLACED`: old document removed, new version uploaded. | perm:`document.update` |
| DELETE | `/documents/flags/:id` | **Only for a row that should not exist** — a bad detector run, a test artifact. Hard-deletes the record. For a swept type (`UNRETRIEVED`, `UNCITED`) the next detection cycle raises it again; **dismiss** is what suppresses a finding. | perm:`document.delete` |

_Audit actions:_ `DOCUMENT_FLAG_RESOLVED`, `DOCUMENT_FLAG_DISMISSED`, `DOCUMENT_FLAG_DELETED` — the acts a person takes. `DOCUMENT_FLAG_CREATED` is deliberately not emitted: raising is a sweep writing many rows per run, and `document_flags.detected_at` already records when it found something.

### 3.2 Ingestion Jobs — `/ingestion-jobs`

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/ingestion-jobs` | Pipeline dashboard. Filter `?status=&documentId=` over `QUEUED\|PARSING\|CHUNKING\|EMBEDDING\|COMPLETED\|FAILED\|CANCELLED`. | perm:`document.read` |
| GET | `/ingestion-jobs/:id` | Job detail + `error_log` + `bullmq_job_id`. **A failed job says why and where:** `errorCode` (`TOO_LONG\|TOO_LARGE_WHEN_OPENED\|NO_READABLE_TEXT\|OCR_UNAVAILABLE\|PROVIDER_FAILURE\|OTHER`) and `failedStage` (`PARSING\|CHUNKING\|EMBEDDING`), with `error_log` kept as the detail. **A waiting job says why:** `waitingReason` is `AI_ALLOWANCE` on a job put back to `QUEUED` at the AI cap, `RETRYING` on one put back after an error BullMQ will retry (its `errorCode` and `failedStage` say which, until the next attempt starts), `null` for an ordinary queue. Every list of jobs carries the same three fields. | perm:`document.read` |
| POST | `/ingestion-jobs/:id/retry` ✎ | Queue a fresh attempt as a NEW job. Accepts `FAILED`, `CANCELLED`, and a `QUEUED` job the queue no longer holds. A job BullMQ still holds, `RETRYING` included, is refused ("This document is already being tried again. Wait for it to finish."). | perm:`document.reindex` |
| DELETE | `/ingestion-jobs/:id` | Cancel a queued/running job. | perm:`document.reindex` |
| GET | `/documents/:id/ingestion-jobs` | Job history for one document. | perm:`document.read` |

### 3.3 Knowledge Search — `/knowledge`

Direct RAG surface, independent of a ticket thread.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/knowledge/search` | Hybrid semantic + keyword retrieval, filtered by tenant **and** the caller's departments (RDM §1.2). Returns ranked chunks with document/page metadata. **The test seam for Domain C** — retrieval with no LLM in the loop, which is the only place isolation can be proven deterministically. At the AI cap it degrades to lexical-only with `degraded: "LEXICAL_ONLY"` rather than 402, and **a provider failure** (an outage, a bad key, a timeout) degrades the same way rather than erroring. | USER |
| POST | `/knowledge/ask` | One-shot Q&A: retrieve → rerank → generate, with citations. Markdown by contract (§2.3). Metered as `purpose = CHAT_ANSWER` with `ticket_id = NULL`. No ticket created, and **no escalation path** — unlike Tier 1 chat there is no conversation to escalate, so `DOC_MISSING` returns an explicit empty answer plus the gap log rather than an invented one. 402 at cap. | USER |
| GET | `/knowledge/articles` | The end-user help center. **An "article" is not a separate entity** — it is a document that is visible to the caller (org-wide ∪ their departments), `INDEXED`, and not soft-deleted. All three: `documentVisibility` is only the department clause, and a soft-deleted document keeps `status = INDEXED`. Filters `?searchTerm=` over titles; sorts by `updatedAt` or `title`. Returns four fields — id, title, `updatedAt`, `chunkCount` — through a NARROW RPC, never a filtered `ListDocuments`. | USER |
| GET | `/knowledge/articles/:id` | One article plus a page of its extracted text, in `chunkIndex` order. Paginated by BLOCK range, since a 200-page handbook is hundreds of chunks; `meta` describes the blocks, not a page of articles. The original file stays available via `GET /documents/:id/download` for anyone entitled to it. With `?passage={chunkId}` (a citation's or search passage's chunk) the answer is the page of blocks holding it, with `passageIndex` marking it; a passage not in this article, or in one the caller can't see, is 404. | USER |

---

## 3b. Voice Input — `/transcriptions` (`speech-service`)

A recording in, its words out, for the person to edit and send themselves. Served by `speech-service` (Python, local Whisper on the CPU); the audio is held in memory for the call and never stored. The service owns no table, so it belongs to no domain: the record of each use is Domain D's, in RDM Table 51.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| POST | `/transcriptions` | Multipart: `audio` (one file, at most 1 MB, of a type in `TRANSCRIPTION_AUDIO_TYPES`; parameters such as `;codecs=opus` are ignored) and `surface` (`ASK` or `TICKET_REPLY`). Answers **200** `{ text, language, durationMs }`, with `language` one of the 99 codes in `TRANSCRIPTION_LANGUAGES`. speech-service decodes the audio itself and refuses anything over 61 seconds. Refusals carry `details.code` (`TranscriptionErrorCode`), so a client never reads the sentence: **413** `AUDIO_TOO_LARGE`, **415** `AUDIO_TYPE_UNSUPPORTED`, **422** `NO_SPEECH` ("No speech was heard!") or `AUDIO_UNREADABLE`, **502** `TRANSCRIPTION_FAILED` ("The recording couldn't be transcribed!"), **503** `TRANSCRIPTION_BUSY` ("Voice transcription is busy. Try again in a moment!"). **6 a minute per person** on the AI throttler tier; the 429 is the throttler's own. A caller with no organization (a Super Admin) is a 400 before speech-service is dialed. A read-only (suspended) organization is refused like any write. After the answer, the gateway records an `ai_transcriptions` row (RDM Table 51) without holding the response. | `USER` |

---

## 4. Analytics & Dashboards (cross-domain read layer)

> **Not a domain.** Analytics owns no tables — it reads across Domains B, C and D. **RDM Domain D is _Analytics, Feedback & Compliance Audit_**, which owns both the trail this section does not touch (`ai_response_feedbacks`, `audit_logs` — endpoints in §2.5 and §2.6, owned by `ticket-service`) and the rollup tables these endpoints read (`ticket_daily_stats`, `agent_daily_stats`, `ai_generation_daily_stats`, `analytics_exports`, RDM Tables 34–37). This section previously carried the "Domain D" label, which made "Domain D" mean one thing here and another in [rdm-spec.md](./rdm-spec.md).

Executive dashboard (product §6.6). Read-only, Redis-cached, `perm:analytics.read` throughout. These read daily rollup tables rather than the raw OLTP tables, and there is deliberately no `analytics-service` — [ADR 0009](./decisions/0009-rollups-are-plain-tables.md).

| Method | Path | Description |
| :--- | :--- | :--- |
| GET | `/analytics/overview` | Headline KPIs for `?from=&to=&departmentId=`: total inquiries, deflection rate, open/resolved counts, CSAT. |
| GET | `/analytics/deflection` | Self-service vs human-agent resolution split over time. |
| GET | `/analytics/response-times` | Avg time-to-first-response and avg time-to-resolution, bucketed. |
| GET | `/analytics/volume` | Ticket volume time series by status / priority / department / channel. |
| GET | `/analytics/agents` | Per-agent productivity: assigned, resolved, avg resolution time, AI-draft acceptance rate. **Acceptance rate reads `ai_generations.outcome`** (`ACCEPTED`/`EDITED`/`DISCARDED`, RDM Table 29) — it was uncomputable before that table existed, since nothing recorded that a draft had been generated at all. |
| GET | `/analytics/knowledge-gaps` | Frequent questions with low retrieval confidence or negative feedback — the content-improvement backlog. |
| GET | `/analytics/ai-usage` | Spend over time from `ai_generations`, broken down **by `purpose`** (chat answer vs draft vs summary vs embedding vs greeting classification) and by `model_name` and `ai_model_tier`, against `monthly_ai_token_budget`. The per-purpose split is what tells a tenant _where_ their AI budget actually goes — often not where they assume. **Also the allowance this billing cycle:** `cycleSpentMicros` (from the counter the allowance gate charges), `planName` and `cycleResetsAt`. `totalCostMicros` stays the spend in the chosen range. **Also voice input this cycle,** whatever the range: `totalTranscriptions`, `totalTranscriptionMs` and `billingCycleStart`, from `ai_transcriptions` (RDM Table 51). |
| GET | `/analytics/documents` | Most-cited documents, **never-retrieved** vs **retrieved-but-never-cited** (RDM Table 27 — two different findings that were previously one flag), citation accuracy from `ai_response_feedbacks.citation_accurate`. Reads `document_chunks` usage counters, not the ledger, which is retention-rolled. |
| GET | `/analytics/satisfaction` | Thumbs up/down trend from `ai_response_feedbacks`. |
| POST | `/analytics/export` | Async report export → `202` with an export id, then `GET /analytics/export/:id` for the signed URL. The job records the tenant timezone, the caller's visibility at request time and the newest rollup `computed_at` it read (RDM Table 37) — an export is a **snapshot**, and two people exporting "last quarter" a week apart must be able to tell why their numbers differ. **The range is days** (`YYYY-MM-DD`, published as that pattern); a value with a time on it is a 400, and on the Java gateway a day that doesn't exist (`2026-02-30`) too. **A range longer than the organization's `analyticsRangeDays` is refused too,** so an export never shows more than the dashboard can. |
| GET | `/analytics/export/:id` | Poll for the file. Another tenant's id answers **404, never 403** — a 403 confirms the id exists. |

---

## 4b. Domain E — Notifications (`notification-service`)

Backed by RDM Tables 23–25: `notifications` (per-recipient feed + read/archive state), `notification_deliveries` (per-channel send tracking), `notification_preferences` (per type/channel opt-in + digest).

Numbered `4b` rather than `5` — the same convention §2.3b and §3.1b already use for sections added after their neighbors were numbered. Inserting a true §5 would renumber seven downstream sections and every cross-reference to them across five documents, for no gain in clarity.

**Every route below is SELF-scoped** — the feed is filtered by `recipient_id = ctx.sub`, never by a client-supplied user id. There is no admin "read someone else's notifications" endpoint, and there should not be one: the feed is a personal inbox, and its contents are already recoverable from `audit_logs` for anyone who legitimately needs them.

**Prefix is `/notifications`, not `/users/me/notifications`** — the §8 ownership map routes by path prefix, and `/users/*` belongs to `auth-service`. A top-level prefix is what makes the owning service unambiguous from the route alone.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/notifications` | Cursor-paginated feed (`?type=&unreadOnly=false&cursor=`), 20/page, newest first. Excludes `archived_at IS NOT NULL` by default. Cursor-, not offset-paginated: the feed grows at the head while being read, and offsets shift rows under the reader. | SELF |
| GET | `/notifications/unread-count` | Integer count of unread + non-archived. Served from the partial index `(recipient_id) WHERE read_at IS NULL AND archived_at IS NULL`, so badge polling stays cheap. **Carries `countedAt`,** the database's time of the count (taken in the same statement), as do the mark-read answers and the `notification:unread-count` push. A client keeps a count only if it's newer than the one it holds; an equal one keeps what's held, a missing one is applied. | SELF |
| POST | `/notifications/:id/read` ✎ | Mark one read (`read_at = NOW()`). Idempotent — re-reading an already-read row is a 200, not a 409. | SELF |
| POST | `/notifications/:id/archive` ✎ | Dismiss (`archived_at = NOW()`). Hidden from the default feed, **not** deleted — `expires_at` + the pruning job own deletion. | SELF |
| POST | `/notifications/read` ✎ | Bulk read, in exactly one of three forms: `{ ids: [] }`, `{ resourceType, resourceId }`, or `{ all: true, before }`. The second is what makes opening ticket #1042 clear all 12 of its notifications in one call, using the `resource_id` index. The third is "Mark all as read": every unread, non-archived notification that arrived up to `before`, which is the `countedAt` of the unread count the person was looking at, sent back unchanged, so one that arrives later stays unread. None of the forms, more than one, half of one, or a `before` in the future is a **400**. | SELF |
| GET | `/notifications/preferences` | Full resolved catalog per (type, channel) — exact match, else `('*', channel)`, else the hard-coded default. Returns the **resolved** value plus whether it came from an explicit row, so the UI can show "inherited" vs "set". | SELF |
| PATCH | `/notifications/preferences` ✎ | Upsert `{ type, channel, isEnabled, digest }`. Unique on `(user_id, type, channel)`, so this is an upsert, never a duplicate-row insert. | SELF |
| POST | `/notifications/devices` ✎ | `{ token, platform, deviceName? }` → registers this install for push. An **upsert on the token**, which handles both cases that look like duplicates and are not: the same install re-registering, and a token FCM reassigned to another account on a shared device — the second overwrites `user_id`, so one person's notifications cannot reach the other. Authentication only, no permission: every user registers their own phone. | SELF |
| GET | `/notifications/devices` | This user's registered devices. **Never carries the token** — a settings screen needs an id to delete by and a name to show, not a 150+ character credential. | SELF |
| DELETE | `/notifications/devices/:id` ✎ | Forget one device, **by row id rather than by token**: a user signing out on a phone they have lost cannot produce that device's token. Somebody else's device is `404`, never `403`. | SELF |
| GET | `/webhook-endpoints` | The tenant's outbound webhook endpoints. **Never carries a secret** — the signing key is shown once, on create and rotate, and no listing returns it. An endpoint the system turned off carries `disabledCode` (`CONSECUTIVE_FAILURES`) and `consecutiveFailures` beside `disabledReason`; a tenant's own enable or disable clears the code. | `organization.read` |
| GET | `/webhook-endpoints/event-types` | The catalog of subscribable event types (the `NotificationType` vocabulary). Declared BEFORE `/:id` so it is not parsed as one. Its existence is what keeps "not subscribed" and "never happened" distinguishable — the provider side of known-gap #25. | `organization.read` |
| GET | `/webhook-endpoints/:id` | One endpoint, with its subscribed types **explicitly** — never an empty list meaning "all". | `organization.read` |
| POST | `/webhook-endpoints` ✎ | Register an endpoint. **HTTPS only**, at least one event type (zero is refused, never created silently useless), and the signing secret is in **this response only**. | `organization.update` |
| PATCH | `/webhook-endpoints/:id` ✎ | Edit URL, description, subscriptions or enable/disable. Absent fields mean "leave"; an empty `eventTypes` is refused, same as create. A tenant re-enabling clears our auto-disable reason and the failure streak. | `organization.update` |
| DELETE | `/webhook-endpoints/:id` ✎ | Delete the endpoint and its delivery history. A credentialed integration "removed" but still listed is the wrong surprise for a security surface. | `organization.update` |
| POST | `/webhook-endpoints/:id/rotate-secret` ✎ | New signing secret, returned once. The old one keeps verifying for a 24h overlap — both signatures ride the header — so a customer rolls without dropping events. | `organization.update` |
| POST | `/webhook-endpoints/:id/test` ✎ | Send a signed test event **through the real delivery path** — same sender, same SSRF guard. An unguarded "send a test event" is an SSRF endpoint with a friendly name. | `organization.update` |
| GET | `/webhook-endpoints/:id/deliveries` | Recent attempts, newest first: status, attempt count, response code, last error. What makes the feature operable without a support thread, and the only surface that makes the auto-disable explicable. | `organization.read` |

**Not exposed over HTTP, deliberately:**

- **`notification_deliveries` has no endpoint.** Delivery state is operational telemetry, not user-facing — a user seeing `BOUNCED` on their own email cannot act on it, and exposing `provider_message_id` leaks the ESP relationship. Surface failures through `/platform/metrics` and alerting instead.
- **No `POST /notifications`.** Notifications are _created by NATS consumers_, never by a client. An HTTP create endpoint would be an unauthenticated-by-design spam vector into other users' inboxes, and would bypass the `event_id` idempotency that makes NATS at-least-once delivery safe.
- **`webhook_deliveries` is read only through `/webhook-endpoints/:id/deliveries`.** A delivery is a fact about a tenant's integration, not about any person, so it is anchored to the EVENT rather than to a notification and gets its own table — and it is retained 30 days, pruned by a daily job, because one row per event per endpoint is unbounded in a way `notification_deliveries` (bounded by events that involve people) never was.
- **`WEBHOOK` is absent from the preference channels, permanently.** The other four are user channels; a webhook endpoint belongs to the organization, so a per-user preference over it would either do nothing or silently break the whole tenant's integration.

_Audit actions:_ none. Reading your own inbox is not an auditable security event, and writing an `audit_logs` row per notification read would produce more audit volume than every other action in the system combined.

---

## 5. WebSocket Namespace (Socket.IO)

Namespace `/ws`, JWT-authenticated on handshake, rate-limited via `ThrottlerStorageRedisService`, fanned out across instances by `@socket.io/redis-adapter`. Rooms: `org:{organizationId}`, `ticket:{ticketId}`, `user:{userId}`, `dept:{departmentId}`, and `ticket:{ticketId}:internal` for agent-only fan-out.

**[ADR 0011](./decisions/0011-websocket-is-a-transport.md).** All seven client→server events now have handlers — `ticket:join`/`leave`, `message:send`, `typing:start`/`stop`, `presence:update` and `ai:stream:cancel` — alongside the AI stream relay and every notification event. The decision came out of a **live disclosure in the shipped `message:new` fan-out**: the ticket room contains the requester, so internal notes reached them, which is why the `:internal` room above exists.

| Direction | Event | Payload / purpose |
| :--- | :--- | :--- |
| C→S | `ticket:join` / `ticket:leave` | Subscribe to a thread (membership re-authorized server-side). |
| C→S | `message:send` | Low-latency send; mirrors `POST /tickets/:id/messages`. |
| C→S | `typing:start` / `typing:stop` | Typing indicators (product §6.5). |
| C→S | `presence:update` | Agent availability (`online \| away \| busy`). |
| C→S | `ai:stream:cancel` | Abort an in-flight generation. |
| S→C | `connection:ready` | **The "you may start talking" signal, and not cosmetic.** Socket.IO fires `connect` on the client as soon as the transport is up — _before_ the server has verified the token and populated the socket's identity rooms — so a client that emits `ticket:join` on `connect` races the server and is told it is unauthorized, intermittently and unreproducibly. Clients must wait for this frame. |
| S→C | `ticket:joined` | Confirms a `ticket:join`, **to the joining socket alone**. |
| S→C | `message:new` | New message in a joined thread. |
| S→C | `message:updated` / `message:deleted` | Edit / redaction. |
| S→C | `ai:stream:chunk` | Token-by-token LLM output. **Markdown arrives incomplete by construction** — mid-stream the client holds an unclosed code fence or half a list ([ai-output-contract.md](./reference/ai-output-contract.md)). The renderer must tolerate unterminated constructs, or the answer flickers between raw and formatted on every chunk. |
| S→C | `ai:stream:attachments-skipped` | Files that were **not** sent to the model. Its own event rather than a field on `ai:stream:done` because it fires _before_ the answer — a user watching a reply stream in about a screenshot they attached should learn it was skipped while still reading, not in the frame that closes the stream. Carries file **names** only; the contents are the thing that could not be sent. |
| S→C | `ai:stream:done` | Final `messageId`, `content`, `citations`, `escalated` and `status`. **The citations are also stored on the message**, so a client that reconciles on `messageId` can rely on the message list after a reload. |
| S→C | `ai:stream:error` | Generation failure or quota exhaustion. |
| S→C | `ticket:created` | A ticket was created. Room `org:{id}`. |
| S→C | `ticket:updated` | Status / priority / assignee change. |
| S→C | `ticket:assigned` | Agent's queue got a new ticket. |
| S→C | `typing` | Peer typing state. |
| S→C | `presence` | Peer presence change. |
| S→C | `notification:new` | In-app notification — the pop-up/toast payload. Carries the full `notifications` row (`title`, `body`, `data`, `action_url`, `priority`, `group_key`, `group_count`) so the client renders and deep-links without a follow-up fetch. |
| S→C | `notification:updated` | An existing notification was **coalesced** — same `group_key`, `group_count` incremented. The client updates the existing toast in place ("12 new messages on #1042") instead of stacking a 12th. Without this event, grouping exists in the database and is invisible in the UI. |
| S→C | `notification:read` | Read/archive state changed **for this user on another device**. Fanned to `user:{userId}`, which every one of that user's sockets joins — so dismissing on mobile clears the desktop badge. `read_at` is per-row, not per-connection; without this event, two open tabs disagree until refresh. |
| S→C | `notification:unread-count` | Authoritative unread total, pushed on every change. Lets the client stop polling `GET /notifications/unread-count` entirely and avoids the drift that comes from incrementing a local counter. Carries `countedAt`: keep the newest count from any source (this push, a refetch, a mark-read answer). |
| S→C | `document:indexed` | Ingestion finished — refresh the KB list. Fanned to the uploader plus each `dept:{departmentId}` the document is scoped to, or `org:` only when it is organization-wide: a department-scoped document is invisible outside its departments, so a tenant-wide announcement would disclose its existence and title to exactly the people that boundary excludes. |
| S→C | `document:failed` | Indexing failed, carrying the pre-redacted `reason`. **To the uploader alone** — a failure is not department news, and without it a Knowledge Manager watches a document sit in `PROCESSING` forever. |

---

## 6. Ops & Infrastructure Endpoints

**[ADR 0010](./decisions/0010-readiness-probes-do-not-cascade.md)** — the decision came out of a live availability bug: gateway readiness gated on gRPC peer health, so one service being down removed every gateway instance from rotation. All three gaps it recorded are now closed: `/version` and `/metrics` ship, and every backing service serves `grpc.health.v1.Health` from its `ops` module — on the port it already listens on, so there is no second listener and the kubelet can probe it natively.

| Method | Path | Description | Auth |
| :--- | :--- | :--- | :--- |
| GET | `/health` | Liveness. | PUBLIC |
| GET | `/health/ready` | Readiness — Postgres, Redis, NATS, gRPC peers, Qdrant. | PUBLIC |
| GET | `/version` | Build SHA + semver. | PUBLIC |
| GET | `/metrics` | Prometheus scrape. **Its own listener on a separate internal port, not a route on the public app** — that is what makes "unreachable from the internet" a property of this process rather than of an Nginx config in another repository. Started _before_ the public listener, so a scraper never finds the app serving traffic while the metrics port still refuses. | internal |
| GET | `/docs` · `/docs-json` | Swagger UI / OpenAPI spec. **[ADR 0028](./decisions/0028-swagger-envelope-is-a-per-route-decorator.md)** — the CLI plugin (which turns 50 files of hand annotation into one config block), the two envelope decorators, and the four cookie auth schemes this API actually uses. Gate exposure on validated config, never on an inline `NODE_ENV` check. | PUBLIC in non-prod |
| GET | `/graphql` | Apollo endpoint + Playground (non-prod). **[ADR 0014](./decisions/0014-narrow-graphql-edge-types.md) and [ADR 0013](./decisions/0013-batch-rpcs-map-from-keys.md).** REST and GraphQL are permanent peers, not a migration — GraphQL is the SPA's read surface, REST keeps commands, files and machine callers. | USER |
| POST | `/webhooks/email/resend` | Email-to-ticket ingestion, as Resend's `email.received` webhook. Verified with the Standard Webhooks signature (`svix-*` headers) over the raw body; the mail itself is then fetched from Resend's receiving API with the gateway's own key. **[ADR 0018](./decisions/0018-inbound-email-routing-and-threading.md)**, **[ADR 0046](./decisions/0046-resend-for-both-directions.md)**. The address is `support+{inbound_token}@…`, so the tenant comes from the envelope recipient rather than from the sender's domain; unknown senders are auto-provisioned only when their domain is already in `allowed_email_domains`, reusing the self-signup rule. Non-user senders remain out of scope, declared rather than discovered. **Attachments on a reply are fetched by storage-service** from Resend's signed URLs through the SSRF guard, two at a time, and bound to the message; a ticket-opening mail's are named in the note, as is every file refused (type, size, ceiling, a bad source). Answers 200 for every verified event it has decided about, 401 for a bad signature, 503 only for a fetch failure a retry can fix. | signature |
| ~~POST~~ | ~~`/webhooks/storage/s3`~~ | **Removed.** A storage-side upload-complete callback is redundant under presign/confirm: `POST /documents/confirm` _is_ the completion signal, and it is the one that carries the caller's identity, the `PendingUpload` authorization and the ingestion trigger. GCS can emit equivalent Pub/Sub notifications, but wiring them would create a **second, racing completion path** — one authenticated and authorized, one not — for the same event. If object-side notification is ever genuinely needed (detecting an upload that was presigned and never confirmed), it belongs as a reconciliation job, not a webhook that competes with confirm. | — |

---

## 7. GraphQL Surface (BFF)

REST stays the contract for uploads, webhooks, and streaming; GraphQL serves the dashboard's nested reads (tech-stack §3), with `DataLoader` batching to avoid N+1 across the service boundary.

**Queries:** `me`, `organization`, `departments`, `users(filter, page)`, `user(id)`, `roles`, `role(id)`, `permissions`, `tickets(filter, page)`, `ticket(id)`, `ticketMessages(ticketId, cursor)`, `documents(filter, page)`, `document(id)`, `ingestionJobs(filter, page)`, `ingestionJob(id)`, `analyticsOverview(range)`, `auditLogs(filter, page)`.

**Not built, and each for a stated reason**:

| Candidate | Why not |
| :--- | :--- |
| `chatConversations` | It is `tickets(source: CHAT, authorId: <caller>)`. **Both arguments** — `source` alone is the tenant-wide chat queue for an agent holding `ticket.read.all`, which is what `GET /chat/conversations` pins `authorId` to prevent. The `source` argument's schema description carries that, because the REST route's NAME used to |
| `knowledgeArticles` | Four scalar fields and no edges. GraphQL would buy field selection on a payload whose largest field is a title, and cost `GET` caching on a help center's most cacheable read |
| `Role.users` | A reverse one-to-many with no `ListUsersByRoleIds` rpc. `userAssigned` is the count and `GET /users?roleId=` is the list; the batch RPC is not worth inventing for a screen that loads one role |
| `auth`, `otp`, `sessions` | Credential flows and commands. A GraphQL twin puts a reset token in a query document, and commands stay REST |
| `platform/*` | Super-Admin operator surfaces with no SPA behind them. Nothing composes them into a screen, which is the whole test |

**Mutations:** `createTicket`, `updateTicket`, `transitionTicketStatus`, `assignTicket`, `escalateTicket`, `sendTicketMessage`, `submitAiFeedback`, `createDepartment`, `assignUserRoles`, `assignUserDepartments`, `updateDocumentScoping`.

**Subscriptions:** `ticketUpdated(ticketId)`, `messageAdded(ticketId)`, `notificationReceived`.

**Field resolvers:** `Ticket.author`, `Ticket.assignee`, `Ticket.department` (resolved cross-service to `auth-service` via gRPC + DataLoader), `Ticket.aiSummary`, `TicketMessage.attachments`, `TicketMessage.citations` → `DocumentChunk`, `IngestionJob.document`, `Role.permissions`.

---

## 8. Service Ownership Map

| Gateway route group | Owning service | Transport |
| :--- | :--- | :--- |
| `/auth/*`, `/users/*` (incl. `/users/me`), `/organizations/*`, `/departments/*`, `/roles/*`, `/permissions`, `/platform/*` | `auth-service` | gRPC `auth.proto` |
| `/tickets/*`, `/chat/*`, `/messages/*/feedback`, `/attachments/*`, `/audit-logs/*`, `/users/me/tickets` | `ticket-service` | gRPC `ticket.proto` + NATS |
| `/notifications/*` | `notification-service` | gRPC `notification.proto` + NATS in |
| `/documents/*`, `/documents/flags/*`, `/ingestion-jobs/*` | `ingestion-service` | gRPC `ingestion.proto` + BullMQ |
| `/knowledge/*`, `/tickets/:id/ai/*`, `/tickets/:id/similar` | `rag-service` (Python) | gRPC `rag.proto` |
| `/transcriptions` | `speech-service` (Python), then `ingestion-service` for the record | gRPC `speech.proto`, then `ledger.proto`'s `RecordTranscription` |
| `/billing/*`, `/webhooks/stripe` | `auth-service` | gRPC `auth.proto` — it owns `organizations`, and entitlements are columns on that row. A separate billing service would need write access to another service's table, which is the thing service-per-database exists to prevent |
| `/analytics/*` | fan-out (`ticket` + `ingestion` + `auth`) | gRPC, Redis-cached |
| `/ws` | `api-gateway` | Socket.IO + Redis adapter |
| _(no gateway route — internal only)_ | `storage-service` | gRPC `storage.proto` + NATS in. Never called by the gateway directly; called server-to-server by whichever service owns the row a file belongs to ([ADR 0024](./decisions/0024-one-upload-mechanism.md)). |

### 8.1 NATS domain events

**gRPC for synchronous cross-service reads, NATS for background triggers** (notifications, sends, side effects). Every subject below is declared in a `*_PATTERNS` constant under `packages/contracts/src/contracts/` — that file is the registry, and a subject that is not in one does not exist. Durability differs per subject: **JetStream** marks the four durable subjects (`jetstream.config.ts`), and every other subject is core NATS, delivered to every replica (no queue groups); see [ADR 0041](./decisions/0041-durable-subjects-are-the-ones-with-nothing-to-reconcile-against.md). `rag-service` has no NATS client: it publishes and consumes nothing here. "The gateway" means both its realtime relay (WebSocket frames) and its response-cache invalidation.

| Subject | Kind | Publisher | Consumers |
| :--- | :--- | :--- | :--- |
| `ticket.created` | core | ticket-service | gateway: realtime relay, cache invalidation |
| `ticket.escalated` | JetStream | ticket-service | gateway: realtime, cache; notification-service (in-app notification) |
| `ticket.assigned` | JetStream | ticket-service | gateway: realtime (`ticket:assigned`), cache; notification-service (in-app notification) |
| `ticket.reassigned` | JetStream | ticket-service | gateway: realtime, cache; notification-service (reassignment alert) |
| `ticket.unassigned` | core | ticket-service | gateway: realtime, cache; notification-service |
| `ticket.status_changed` | JetStream | ticket-service | gateway: realtime, cache; notification-service |
| `ticket.message_created` | JetStream | ticket-service | gateway: realtime fan-out, cache; notification-service (upsert grouped) |
| `ticket.message_updated` | core | ticket-service | gateway: realtime (`message:updated`, the same room split as the message itself), cache |
| `ticket.message_redacted` | core | ticket-service | gateway: realtime (`message:deleted`), cache. **Named for what happened, not for the frame it produces** — the row survives with its content replaced, and calling it `deleted` would invite a consumer to remove it from a timeline whose gaps are the point |
| `document.uploaded` | core | ingestion-service | ingestion-service (enqueues the BullMQ ingestion job) |
| `document.indexed` | core | ingestion-service (the ingestion worker) | gateway: realtime, cache |
| `document.ingestion_failed` | core | ingestion-service (the ingestion worker) | gateway: realtime, cache |
| `document.scope_changed` | core | ingestion-service | ingestion-service (the fan-out job that re-writes the document's points), gateway cache. **A separate subject from `uploaded`** because it is a re-write of existing points rather than a first index — conflating them would make a re-scope re-embed the whole document |
| `email.inbound_rejected` | core | api-gateway (inbound webhook) | notification-service (bounce the sender). **An event, not an RPC**: the webhook must answer 200 whatever happens, so the drop path must not be able to fail because a mailbox was slow — and the drop path is precisely the one that must never throw |
| `notification.email.send` · `notification.sms.send` | JetStream | auth-service | notification-service delivery workers. Notifications travel over NATS rather than gRPC because they are background side effects — a caller never waits for a provider round trip. `emit`; nothing replies |
| `notification.in_app.create` | JetStream | the limit-alert publisher (auth-, ingestion-service), ingestion-service (quota alerts), auth-service (billing events, dunning), notification-service (webhook delivery failures) | notification-service — the subject Domain E subscribes to for in-app notifications |
| `notification.created` | core | notification-service | gateway realtime, to `user:{id}` (`notification:new`). Written first, emitted fire-and-forget, so a disconnected user still finds the row on next load |
| `notification.updated` | core | notification-service | gateway realtime (`notification:updated`) — an existing row was **coalesced**, same group key, higher count |
| `notification.read` | core | notification-service | gateway realtime (`notification:read`) — read/archive state changed, so a dismissal on one device clears the badge on another |
| `audit.record` | JetStream | every service with an `AuditPublisher` (auth, ingestion, notification, storage, ticket) | ticket-service (`AuditConsumer`) |
| `storage.object.superseded` | core | auth-service (avatar replace/clear), ticket-service (attachment delete), ingestion-service (document replace) | storage-service (async object delete) |
| `organization.status_changed` | core | auth-service, beside every write of an organization's status or deletion | gateway realtime: every replica clears its cached status and closes that organization's sockets when the new status refuses reads |
| `billing.entitlements_changed` | core | auth-service (Stripe webhook) | ingestion-service (invalidate the cached settings/tier for that tenant — a stale cache keeps a downgraded tenant on the premium model), gateway cache |
| ~~`quota.exceeded`~~ | — | — | **Not a subject.** The quota signal is a notification _type_ (`quota.threshold` in `NOTIFICATION_TYPES`, RDM Table 23), delivered through `notification.in_app.create` like any other. There is no publisher and no `*_PATTERNS` entry — it was specified here and never built |

---

## 9. Permission Code Registry (seed)

`permissions.code` uses `target.action` (RDM Table 6).

```txt
organization.read      organization.update    organization.delete
department.read        department.create      department.update      department.delete
department.member.assign
user.read              user.create            user.update            user.delete
user.invite            user.lock              user.role.assign       user.2fa.reset
user.session.read      user.session.revoke
role.read              role.create            role.update            role.delete
role.permission.assign
ticket.read.all        ticket.create          ticket.update          ticket.delete
ticket.assign          ticket.assign.self     ticket.reassign        ticket.escalate        ticket.resolve
ticket.export          ticket.ai.use          ticket.message.moderate
document.read          document.create        document.update        document.delete
document.share         document.reindex
analytics.read         audit.read             audit.export
```

**Default system roles** (`organization_id IS NULL`, `is_system_role = true`):

| Role | Grants |
| :--- | :--- |
| **Org Admin** | everything except `platform.*` |
| **Knowledge Manager** | `document.*`, `analytics.read`, `ticket.read.all`, `department.read` (the analytics department filter) |
| **Support Agent (Tier 2)** | `ticket.*` (minus `delete`/`export`), `document.read`, `user.read`, `department.read` (to assign within a department) |
| **End User** | `ticket.create` (to open a ticket from the form), and otherwise own tickets + `/chat/*` + `/knowledge/search`, authorized by ownership and tenancy rather than permission rows |

---

## 10. Build Order

| Phase | Endpoints |
| :--- | :--- |
| **1 — Identity core** | `/auth/*` (register, login, refresh, logout, me), `/auth/password/*` + `/auth/email\|phone/verify*` (`password_reset_tokens`, `otps`), refresh-token rotation with `family_id` replay detection, and the expiry-pruning cron over `device_sessions` + `otps` + `password_reset_tokens`, `/users/me`, `/organizations/current`, `/departments/*`, `/users/*`, `/roles`, `/permissions` |
| **2 — Hardening** | 2FA, `/auth/sessions/*`, OAuth, invitations, lock/unlock, quota + lifecycle gates, `/audit-logs` |
| **3 — Helpdesk** | `/tickets/*`, `/tickets/:id/messages`, attachments, status machine, assignment, `/ws` chat |
| **3b — Notifications (Domain E)** | `/notifications/*` (§4b), the `notifications`/`notification_deliveries`/`notification_preferences` schema, the NATS consumer that creates rows from `ticket.*` events, and the `notification:*` WS events. **Runs alongside phase 3, not after it** — every phase-3 event (`ticket.assigned`, `ticket.message_created`) already specifies "→ notification" in §8.1, so shipping the helpdesk without this means shipping events with no consumer. `notification-service` today handles only fire-and-forget email/SMS and owns no database; the feed needs one. |
| **4 — Knowledge** | `/documents/*`, `/ingestion-jobs/*`, department scoping |
| **5 — AI** | `/knowledge/search` · `/ask`, `/chat/*`, `/tickets/:id/ai/*`, streaming, cost metering (`ai_generations` + the Redis counter), `/feedback`. **The settings layer ships with this phase, not after it** — every model choice reads `settingsFor(orgId)` from day one, because retrofitting it means auditing every LLM call site in two languages ([ADR 0007](./decisions/0007-settings-layer-owns-model-names.md)) |
| **5b — Billing** | `/billing/*`, `/webhooks/stripe`, the entitlement writer, `billing_events` ([ADR 0026](./decisions/0026-stripe-webhook-idempotency.md)). After phase 5 because cost metering must exist before a plan can grant an AI budget that means anything |
| **5c — AI tiers** | `ai_model_tier` wired into the settings layer and mapped from Stripe price ids. One column and one mapping, _because_ 5 built the indirection and 5b built the writer |
| **6 — Insight** | `/analytics/*`, `/platform/*`, GraphQL layer, exports |

---

## 11. Open Decisions

**All resolved** (see details in RDM §2 Tables 23–27 and `docs/schema-corrections.md`):

1. ✅ **Ticket categories** — Resolved by removing `ticket_categories` table (simplification). **Departments ARE the category taxonomy.** Replaced with `ticket_assignments` (RDM Table 26) to track full lifecycle: who held each ticket, when, which department, and why reassigned. This provides the missing assignment audit trail (INITIAL | ESCALATION | SKILL_MISMATCH | WORKLOAD_BALANCE | REASSIGNMENT).

2. ✅ **Notifications persistence** — Resolved as three-table schema (RDM Tables 23–25): `notifications` (feed + read/archive state), `notification_deliveries` (multi-channel send tracking), `notification_preferences` (per-type/channel opt-in + digest batching). Phase 3 blocking.

3. ✅ **KB articles** — Resolved by omission. Dropping `/knowledge/articles` endpoints; recommendation surfaces document chunks + similar tickets via `/tickets/:id/ai/suggestions`. If curated content is needed later, add `documents.source_type = AUTHORED` and funnel through the same ingestion/chunk/embed/cite pipeline.

4. ✅ **Ticket channel** — Resolved by adding `tickets.source ENUM (WEB | CHAT | EMAIL | API)`. Unblocks `/analytics/volume` and `/analytics/deflection` breakdowns by channel. Phase 3.

5. ✅ **`documents/stale` detection** — Resolved as `document_flags` table (RDM Table 27) with `flag_type ∈ { OUTDATED | UNRETRIEVED | UNCITED | LOW_CONFIDENCE | NEGATIVE_FEEDBACK | CONFLICTING }`. Heuristics ship in phase 4 and read `document_chunks` usage counters, **not** the ledger, which is retention-rolled; LLM conflict detection (CONFLICTING) in phase 6 with scheduled batch jobs. `UNRETRIEVED` (never once retrieved) and `UNCITED` (retrieved repeatedly, never cited) were originally one flag under a name that fit only the first.

6. ✅ **Invitation persistence & email scoping** — `/users/invitations` had no backing table, and `users.email` was globally `UNIQUE`, which made one human equal to one tenant forever: contractors could not be invited, and soft-deleting a user locked their address permanently. Resolved by (a) scoping email uniqueness to `(organization_id, email)` via two partial indexes filtered on `deleted_at IS NULL` (RDM §1.10, Table 3), and (b) adding `user_invitations` (RDM Table 28). Costs a tenant-disambiguation step on login (`POST /auth/login/tenant`). Both halves are **implemented**; the reasoning is preserved in [ADR 0020](./decisions/0020-email-uniqueness-is-per-tenant.md).

**Previously resolved:** password reset and email/phone verification tokens now have first-class tables — `password_reset_tokens` and `otps` (RDM §1.9, Tables 11–12) — so no stateless-JWT fallback is needed.
