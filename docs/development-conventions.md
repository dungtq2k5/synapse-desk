# Development Conventions

**Audience:** every developer writing code in this repository.

**Scope:** rules and examples only. Current state lives in [`reference/`](./reference/), reasoning lives in [`decisions/`](./decisions/). See [README.md](./README.md).

Read §1 and §2 before your first commit. Use §14 as a pre-PR checklist.

Wording is deliberate:

- **MUST / MUST NOT** — a reviewer should block the PR.
- **SHOULD** — deviate only with a comment saying why.
- **MAY** — genuine discretion.

Every rule here exists because getting it wrong produces a failure that is *silent*. Loud failures don't need conventions; the compiler catches those.

---

## 1. The Golden Rules

1. **Search `packages/` before you write a helper.** If two services need it, it belongs in a shared package — `contracts`, `core`, `nest-common` or `grpc-proto` — not copied. (§3)
2. **Never trust the client for identity or tenancy.** `user_id`, `organization_id`, `department_ids` and `permission_codes` come from the JWT via `@CurrentUser()`, never from a path, body or query. (§4)
3. **Never trust the client for provenance either.** `ip` / `userAgent` are *observed* by the gateway (`RequestOrigin`), never claimed by the caller. (§4.3)
4. **Every Prisma query on a soft-deletable table filters `deletedAt: null`.** Prisma cannot do this for you. (§7.1)
5. **Every unique constraint on a soft-deletable table is enforced in code, not in the schema.** (§7.2)
6. **Never declare an `enum` in `schema.prisma`.** Enumerated columns are `String`; the values live in `@synapsedesk/contracts`. (§7.3, [ADR 0001](./decisions/0001-no-prisma-enums.md))
7. **Controllers return raw data.** `TransformInterceptor` owns the envelope. (§5.1)
8. **Every gRPC call goes through `BaseGrpcClient.call()`** — that is what supplies the deadline and packs the metadata. (§6.3)
9. **Choose the hash by how the value is looked up**, not by habit. (§8.1)
10. **Production must be silent.** No internals, no stack traces, no "requires permission X" hints past the gateway boundary. (§8.4)
11. **gRPC for reads, NATS for side effects.** A mail outage must never fail a registration. (§6, §9)
12. **Reset test state in `beforeEach`, and match the strategy to whether the service has seeded rows to preserve.** (§13.3)

---

## 2. Architecture & Layering

**Ownership holds even before a service exists.** A table belongs to the service that owns its domain, whether or not that service is built yet — `audit_logs` belongs to `ticket-service`, so Domain A *publishes* audit events rather than growing its own table. Writing a table into the wrong service is a migration problem later, not a shortcut now.

### 2.1 Layering inside a service

```txt
gateway:   Controller ──> *-grpc.client.ts ──> (wire)
              │                  │
           DTOs +            extends BaseGrpcClient
           guards            mapper: proto -> DTO

service:   *-grpc.controller.ts ──> *.service.ts ──> PrismaService
                                        │
                                    mapper: Prisma row -> proto
```

- A gateway **controller MUST NOT** contain business logic, build a gRPC `Metadata` object, or touch Prisma (it has no database).
- A gateway **`*-grpc.client.ts` MUST return proto types only** — it never imports a DTO or a mapper. Conversion is the **mapper's** job and the **service's** to invoke (§6.3).
- A service **`*-grpc.controller.ts` MUST be a thin adapter**: unpack metadata, delegate, return the proto message. No queries, no branching.
- A service **`*.service.ts` MUST NOT know about HTTP.** It throws `RpcException` with a gRPC `status`, never `BadRequestException`. (§6.4)
- **`packages/` MUST NOT import from `services/` or `apps/`.** Ever.
- **The web client's server MUST NOT hold a session, refresh a token, call anything but the gateway's public API, or decide access** ([ADR 0047](./decisions/0047-the-web-server-is-a-renderer.md)). Every server call is `cache: 'no-store'`. `web-client.spec.ts` holds what a scan can see.
- **`@synapsedesk/contracts` and `@synapsedesk/core` MUST NOT import a Node built-in, NestJS, gRPC or any other server package**, `import type` included — a browser imports them. `core` may import `contracts`, and nothing else of ours. `browser-safe.spec.ts` holds both. `packages/grpc-proto` is where the wire lives.
- **A provider that holds a connection MUST be an `@Injectable` class implementing `OnModuleDestroy`, registered with `useClass`.** Nest calls lifecycle hooks only on providers it instantiated from a class; a value returned by `useFactory` is just a value, so implementing the interface on it does nothing and no warning is issued. The connection is then never closed on `app.close()` — one leak per restart in production, and a test run that passes and then hangs with no output. `common/redis/redis.service.ts` is the reference.

### 2.2 Where a new file goes

| You are adding… | Put it in |
| :--- | :--- |
| A type or constant two services need | `packages/contracts/src/configs/*.config.ts` |
| A NATS message shape | `packages/contracts/src/contracts/*.contract.ts` |
| A pure function two services need | `packages/core/src/utils/` |
| Server code two services need — NestJS, NATS, Redis | `packages/nest-common/src/` |
| A helper the test suites share | `packages/testing/src/` |
| A guard that reads the repository | `packages/repo-guards/src/` |
| A proto enum ↔ domain enum bridge | `packages/grpc-proto/src/mappers/` |
| A gRPC DI token / path / channel option | `packages/grpc-proto/src/constants.ts` |
| A pure function used by one service only | `services/<svc>/src/common/utils/utils.ts` |
| A gateway guard / interceptor / decorator | `services/api-gateway/src/common/<kind>/` |
| A REST request/response shape | `services/api-gateway/src/modules/<mod>/dto/rest/` |
| A GraphQL request/response shape | `services/api-gateway/src/modules/<mod>/dto/graphql/` — **independent of the REST DTO** (§12.2) |
| A screen, component or web helper | `apps/web/src/` |

## 3. Shared Libraries — Use Them

These libraries exist so services agree with each other on the wire and on shared domain values. Each package's entry point is its `src/index.ts`: `contracts`, `core`, `nest-common` and `grpc-proto`.

Import by package name, **never by relative path across app boundaries**:

```ts
import { RequestContext, PermissionCode } from '@synapsedesk/contracts';
import { toTimestamp, GRPC_DEADLINE_MS } from '@synapsedesk/grpc-proto';
```

**MUST NOT:** hand-roll a `new Date(seconds * 1000)`, write a `{ seconds, nanos }` literal, cast a proto enum to a domain enum, or build a bare `new Metadata()` outside `packages/grpc-proto`.

**MUST:** call `normalizeEmail()` (`@synapsedesk/core`) at every email entry point. One path that skips it makes `JOHN@acme.com` a second account.

### 3.1 Adding to a shared library

1. Confirm a **second** consumer exists or is imminent. One consumer ⇒ keep it local.
2. Add it to the owning module and export from the entry point (`main.ts` / `index.ts`).
3. Document *why it is shared* in the docblock, not what it does.

### 3.2 `as const` or an explicit element type — decided by which one is the source

A constant array is one of two things, and the shape follows from which:

| The array is | Shape | Because |
| :--- | :--- | :--- |
| The **source** of a union type | `as const` | `(typeof X)[number]` only narrows if the literals are preserved — `PERMISSION_CODES`, `OCR_LANGUAGES` |
| A **subset** of a union that already exists | `readonly T[]` | The union is the source; annotating with it is what makes a wrong member a compile error — `NON_LATIN_OCR_LANGUAGES: readonly OcrLanguage[]` |
| Both — a subset whose members must also stay literal | `as const satisfies readonly T[]` | `ALLOWED_DOCUMENT_MIME_TYPES` |

Same rule for a scalar: `const CHEAP_MODEL: AiModel = '…'` when the union exists, so a typo is caught where it is written rather than where it is used.

**A field typed `string` where a union exists is a bug, not a style choice** — it is the shape that lets a value be filtered out or silently defaulted downstream. Narrow at the boundary by *parsing*, never by casting at the point of use: a cast moves the failure, a parse removes it (`parseOcrLanguages`).

---

## 4. Multi-Tenancy, Identity & Request Scoping

### 4.1 Reading the caller

```ts
@Get()
@UseGuards(JwtAuthGuard)
findAll(@CurrentUser() ctx: RequestContext) { … }

// or one field
findOne(@CurrentUser('organizationId') orgId: string | null) { … }
```

- `@CurrentUser()` requires an authenticating guard. Without one it throws a 500 that *names the missing guard*.
- A caller mid-2FA-challenge has **no** permissions and **no** organization. Use `@Current2faUser` + `Jwt2faGuard` there. Never `@CurrentUser`.
- `req.user` is typed `MaybeJwtPayload`. **MUST** narrow with `isFullJwtPayload()`; **MUST NOT** cast to `JwtPayload` — that cast reads a half-authenticated request as a complete one with silently empty permissions.

### 4.2 Tenant isolation

- `organizationId === null` means **platform Super Admin** (`is_super_admin = true`), kept in lockstep by a DB CHECK constraint. It does *not* mean "no tenant".
- Every query touching a tenant-scoped table is filtered by the caller's `organizationId`. The scoped client does this; don't write the filter by hand.
- **A Super Admin reaches tenant data only through the platform API.** `scoped(context)` refuses one (`FAILED_PRECONDITION`, "use the platform API", a 400 at the gateway); `/platform/*` handlers read through `unscoped('platform')` after `requireSuperAdmin`, and a Super Admin's own account through `unscoped('own account')`.
- **A read or write by a resource id is answered by the service that owns the row, through its scoped client,** so another tenant's id is "not found", never a different answer. The gateway does not compare a caller's tenant with a resource's by hand; each service's `tenant-probe.e2e-spec.ts` holds the property per RPC, and its `scoped-client.e2e-spec.ts` holds each tenant rule on its own.
- The gateway **MUST NOT** accept `organizationId` as client input. Sole exception: `/platform/*`, where the tenant is an explicit path segment and `SUPER` is required.
- **Query tenant data through `prisma.scoped(context)`**, never the bare client ([ADR 0053](./decisions/0053-every-query-on-tenant-data-goes-through-a-tenant-scoped-client.md)). It adds the tenant to every read and bulk write and checks every create. A new model needs a `TenantRule`, or the build fails.
- **`prisma.unscoped(reason)` is for what crosses tenants by nature,** with a reason from `UNSCOPED_REASONS`, in a file the guard lists. Raw SQL on a tenant table binds the organization id as a parameter, also in a listed file.
- **Soft delete stays at the call site:** the scoped client adds the tenant only.
- **A new id-taking RPC is covered by its service's `tenant-probe.e2e-spec.ts`,** whose table must list it.

### 4.3 Provenance

`RequestOrigin` (`{ ip, userAgent }`) is what the gateway *observed*. It is written to `device_sessions`, `password_reset_tokens` and `audit_logs`.

- **Read it with `@CurrentOrigin()`** — it needs no guard, which is the point: provenance exists for anonymous callers. An authenticated handler taking `@CurrentUser()` needs neither; `RequestContext` extends `RequestOrigin`. **Never** add `@Req() request: Request` just to reach `req.ip`.
- Pass it into every gRPC call — `BaseGrpcClient.call(invoke, origin)` requires it.
- For a background job with no real request, use the frozen shared `UNKNOWN_ORIGIN`, not an inline `{ ip: '', userAgent: '' }`.
- `app.set('trust proxy', N)` — **N is a hop count.** Behind both an ALB and Nginx it must be `2`, or every provenance column records Nginx's address.

### 4.4 Entitlements and limits — every layer narrows, no layer widens

Four things can bound one operation: a **platform ceiling** (a code constant), the **plan grant** ([RDM Table 40](./rdm-spec.md)), the grant **denormalized onto the tenant**, and the tenant's own **override**. The effective limit is the `min()` of all of them.

- **Read the `min()`, never one layer.** A reader that trusts the plan column alone ignores a tenant that narrowed itself; one that trusts the override alone ignores the plan. Compose at the read site.
- **A plan may only narrow.** The platform ceiling protects a parser or a transport, and is not sellable — so a plan column is an argument to `min()`, never a replacement for it. Selling more than the platform admits must stay unexpressible.
- **An override above the ceiling is REFUSED, not clamped.** Clamping accepts a request that asked for a self-service entitlement grant and silently gives less; the edge must 400.
- **A plan grant is `NOT NULL`; a tenant override is nullable.** A subscription always grants a value, so a blank grant is a bug. `NULL` on an override means "the tenant configured nothing", which is the normal state — the two nullabilities carry different meanings and must not be unified.
- **Denormalize the grant onto the tenant row.** Enforcement paths read one row; joining the catalog on every presign puts it in the hot path of the highest-volume route in the system.
- **The direction of dial-out is fixed: `ingestion-service` calls `auth-service`, never the reverse.** Auth owns the limits, ingestion owns storage and document counts, and neither can produce a whole verdict — the **gateway** composes the legs and reports **which dimensions each run actually covered**. An unevaluated dimension and an evaluated-and-clear one are different answers; collapsing them lets a downgrade through on a timeout.
- **Adding a dimension is five edits, not one:** the plan column, the denormalized tenant column, the `min()` at every read, the composer's coverage list, and [rdm-spec.md](./rdm-spec.md). A dimension added to only the first two enforces nothing.

---

## 5. REST API Conventions (gateway)

### 5.1 The response envelope

```json
// success — built by TransformInterceptor
{ "success": true, "statusCode": 200, "message": "OK", "warning": null, "data": {} }

// failure — built by AllHttpExceptionFilter
{ "success": false, "statusCode": 404, "path": "/api/v1/users/x", "timestamp": "…", "error": "User not found!" }
```

**`details` is optional on a failure** and absent unless a refusal has data a client must act on (a plan over its limits, the organization's status). Never put a sentence there; the sentence is `error`.

`success` is the single discriminant a client branches on. Therefore:

- Handlers **MUST** return raw data. Returning `{ data, message }` yields a double-wrapped response.
- Static message → `@ResponseMessage('User created')`.
- Runtime message/warning → `@Res({ passthrough: true })` then `res.locals.message = …`. Dynamic wins over static.
- A `void` handler still emits `data: null` — never `undefined`, which `JSON.stringify` drops.
- **GraphQL bypasses the envelope.** Any new global interceptor **MUST** branch on `getType<GqlContextType>() === 'graphql'`, as the existing interceptor and filter already do.

### 5.2 DTOs

- One class per direction: `dto/rest/create-user.dto.ts`, `dto/rest/user-response.dto.ts`. **No shared base class, no `dto/base/`** (§12.2).
- The global `ValidationPipe` runs `whitelist: true, forbidNonWhitelisted: true, transform: true`. An undeclared body field is a **400**, so a DTO missing a field silently rejects valid traffic.
- Primitives from query/param need `@Type(() => Number)` — everything arrives as a string.
- **An optional request field is `@OptionalNonNull()` or `@OptionalNullable()`, never `@IsOptional()`.** `@OptionalNonNull()` leaves an absent field alone and answers an explicit `null` with a 400 naming the field ("`<path>` can't be null; leave it out instead"). `@OptionalNullable()` is only for a field where `null` has its own meaning, such as "clear it", and that field is typed `| null`, so every use has to handle it. An absent field takes its default; a `null` never overwrites one. `request-null.spec.ts` refuses an `IsOptional` import in the gateway's `src` and holds each field's `| null` type to its decorator. GraphQL arguments are the exception the protocol makes: an optional argument is nullable in GraphQL, so they're `@OptionalNullable()` and map `null` to unset.
- **`@IsNullable()`** permits an explicit `null` while still requiring the key. Response DTOs use it (§6.5).
- **A validator publishes its rule.** Use `StrongPassword()`, `PublishedMatches()`, `PublishedISO8601()` and `PublishedNumberString()` (`common/decorators/published-validators.decorator.ts`), which validate and write the OpenAPI `pattern` together. A rule no keyword can express carries a fixed sentence in its description. `published-validators.spec.ts` refuses the bare `class-validator` forms in a request DTO.
- List endpoints **MUST** extend `SearchPaginationDto` (`common/dto/rest/search-pagination.dto.ts`, defaults from `DEFAULT_SEARCH`) and return `PaginationResponseDto<T>`.

#### `?` on a request field, and when to replace it with a default

A `?` costs every layer below a branch on `undefined`. Prefer a real default plus an explicit **`@ApiPropertyOptional()`** — the Swagger plugin derives `required` from **TypeScript** optionality, not from the validator, so dropping the `?` without the decorator documents the field as required and a generated client refuses to send the request without it.

**Three cases where the `?` is load-bearing and MUST stay:**

- **The proto field has explicit presence.** `optional int32 max_agent_seats` distinguishes absent from `0`; a plain `int32` cannot. A default on a DTO feeding an `optional` field either invents a value the owning service meant to choose (`CreatePlatformOrganization` — the proto says "absent takes the schema default rather than zero") or, on a PATCH, **resets the column on every unrelated update**. Read the `.proto` before removing the `?`.
- **The route SETS a collection.** `SetUserRolesDto.roleIds` is required on purpose: defaulted to `[]`, an omitted body reads as "strip every role" instead of "change nothing".
- **The absent value is not expressible.** If no value in the type means "the caller said nothing", `undefined` is the only honest answer.

Where absent and empty are indistinguishable on the wire — every `repeated` field, and any implicit-presence scalar — the `?` buys nothing and the default is strictly better.

**A default is only a DEFAULT once the downstream branch is deleted.** Adding `= []` to the DTO while `dto.field ?? []` survives in the mapper gets the ceremony and none of the benefit: the value is supplied twice, and nothing says which one is doing the work. Removing the `?` is half the change — the other half is deleting every `??` the `?` was paying for, which is the cost the rule above is written to recover.

**No runtime test can see the difference**, because both arrangements put the same bytes on the wire. Measured: with the DTO default removed AND the mapper branch restored, every assertion about the outgoing message still passes. The guard is therefore a scan — `default-branch-pairing.spec.ts` fails when a mapper branches on a field its DTO already defaults. A field whose DTO carries NO default is none of that check's business: `clearStripeProductId` resolves its absent case at the mapper precisely because a default at the DTO would clear the column on every unrelated PATCH.

**A constant spread into a `create` MUST be typed to the shape it is spread INTO, not the shape it came from.** Object literals get excess-property checks; **spreads do not**. So `{ ...SOME_CONSTANT }` passed to a Prisma `create` is unchecked for extra fields, it compiles, and the failure surfaces at the database rather than at the compiler. Measured: spreading a nine-field entitlement constant — one field of which is a PLAN's label with no column on `organizations` — into an organization create broke 359 tests at runtime with a clean build. Derive the narrower shape (`Omit<…>`) and `satisfies` it, so a field added to the wider type still has to be answered on both paths.

**A default is VALIDATED, so it must satisfy the field's own bounds.** `@OptionalNonNull()` skips only `undefined`; a defaulted field always holds a value, so the validators run on it. `limit: number = 0` beside `@Min(1)` rejects every request that omits the field — a 400 on the default path, which no test that always sends the field will catch.

### 5.3 Guard matrix

Order matters — Nest runs guards left to right.

| Guard | Purpose | Put it on | **Never** put it on |
| :--- | :--- | :--- | :--- |
| `JwtAuthGuard` | Requires a valid access token | everything authenticated | `/auth/login`, `/auth/register`, `/auth/refresh` |
| `Jwt2faGuard` | Authorizes the 2FA challenge leg only | `/auth/login/2fa` | anything else |
| `GuestGuard` | Rejects callers who already hold a live session | `/auth/login`, `/auth/register` | any authenticated route — it would reject 100% of traffic |
| `EmailVerifiedGuard` | Requires a proven email | routes that **send mail on the tenant's behalf** — invitations today | `/auth/*`, and **especially** `/auth/email/verify*` — that deadlocks the account permanently. Also anything a new user needs before they are verified, e.g. `GET /knowledge/articles*` |
| `PermissionGuard` | RBAC via `@RequirePermission` | after `JwtAuthGuard` | before it |

- **Unverified is not unauthenticated.** An unverified user has a real session and a real identity; they are *limited*. That limit belongs on the routes below, not on the verification endpoints.
- **`EmailVerifiedGuard` guards OUTBOUND MAIL, not spend.** This row used to read *"anything spending quota or sending mail"*, and five controllers disagreed with it in silence — tickets, documents, chat, and both `/knowledge` AI routes all spend and none carries the guard. The narrow rule is the one the code already argues: `departments.controller.ts` says it is ungated because *"unlike invitations, nothing here sends mail on the tenant's behalf"*, and `otp.controller.ts` says the guard would deadlock the account. Spend is bounded by the AI cap per tenant and by `ROUTE_THROTTLE` per user; verification adds nothing those two do not already enforce, and it would lock a brand-new user out of the self-service path before they ever open a ticket.
- **The help center is explicitly ungated.** `GET /knowledge/articles*` spends nothing and is what someone reads *instead of* raising a ticket. Gating deflection behind a verification mail is the wrong end of the funnel.
- `GuestGuard` checks **only the access token**, on purpose. It is a UX guard, not a security control — failing open is correct.

### 5.4 Permissions

- `@RequirePermission(...)` is **ANY**, not ALL. For a route needing two distinct grants, stack the guard twice.
- The tuple type makes `@RequirePermission()` a compile error — empty metadata would read as "no permission required".
- `isSuperAdmin` bypasses `PermissionGuard` entirely.
- **`PERMISSION_CODES` in `@synapsedesk/contracts` is the single source of truth**: it derives the `PermissionCode` union *and* seeds the `permissions` table. Adding one means editing that array, `PERMISSION_NAMES`, the relevant `SYSTEM_ROLE_PERMISSIONS`, and [api-endpoints-plan.md §9](./api-endpoints-plan.md).

### 5.5 Cookies

- Tokens ride in cookies named by env var (`JWT_ACCESS_NAME`, `JWT_REFRESH_NAME`, `JWT_2FA_NAME`, `TENANT_SELECTION_NAME`, `DEVICE_TOKEN_NAME`). **Never hardcode a cookie name**, and never read one outside `JwtCookieService`. All are HTTP-only with `SameSite` from `COOKIE_SAMESITE`.
- **Response bodies carry no tokens.** `settleLogin()` in `auth.controller.ts` is the reference — it sets cookies and returns `{ user }` or a challenge flag.
- Login is a **three-way** outcome (tokens · `requiresTenantSelection` · `requiresTwoFactor`), and **tenant selection is resolved before 2FA** — `enforce_two_factor` is per-tenant and unanswerable until the tenant is known. Any new entry point that issues a session routes through the same helper.
- The gateway **verifies, never mints**: it holds only *public* JWT keys. Do not add a private key to the gateway.

### 5.6 Versioning

Routes are `/api/v1/…` because the global prefix is `api` and Nest URI versioning supplies `v1` as the default ([ADR 0045](./decisions/0045-uri-versioning-under-the-same-paths.md)). `GLOBAL_PREFIX` is the word `api`; the Joi rule refuses anything carrying a version, because a prefix of `/api/v1` under versioning serves `/api/v1/v1/…` while the probes stay green.

- **A breaking change to a route is `@Version('2')` on its controller**, served beside `v1` — never an edit to the `v1` shape. ADR 0032's count was for the era before versioning existed; it is closed, not continued.
- **Ops routes are version-neutral as well as prefix-excluded.** `HealthController` and `VersionController` declare `version: VERSION_NEUTRAL`; the two mechanisms are separate and a probe must escape both. `/v1/health` is a 404 and a test says so.
- **One options object, three bootstraps.** `API_VERSIONING` in `ops-routes.ts` is called from `main.ts` and both e2e bootstraps; the `versioning-contract` sweep pins that, because a bootstrap that forgets it is green in e2e and 404 in production.

---

## 6. gRPC Conventions

### 6.1 Contract first

`.proto` files live in `packages/grpc-proto/src/proto/<package-path>/`. Change the proto → `npm run proto:generate` → fix both ends. **Never hand-edit `src/generated/`.**

- The directory path **MUST** equal the package name with dots as slashes: `package synapsedesk.auth` ⇒ `proto/synapsedesk/auth/`. `buf lint` enforces this. Protobuf's type namespace is flat and global, so a bare `package auth` claims that name process-wide.
- Tooling is `buf` (an npm devDependency), **not** a system `protoc`.

| Command | Does |
| :--- | :--- |
| `npm run proto:generate` | Regenerates `src/generated/` per `buf.gen.yaml` |
| `npm run proto:lint` | Enforces the layout + naming rules in `buf.yaml` |
| `npm run proto:breaking` | Diffs the wire contract against `main` |

The package is deliberately **unversioned** (no `.v1`), so there is no v2-beside-v1 escape hatch. `proto:breaking` is the only thing between an edit and a wire-incompatible deploy — keep it in CI.

### 6.2 Bootstrap

A service's bootstrap connects its servers through `connectGrpcServer` (`@synapsedesk/grpc-proto`) and `connectNatsServer` (`@synapsedesk/nest-common`), and its Redis client through `createServiceRedis`; none is written out per service. Server (`main.ts`) and client (`ClientsModule.register`) **MUST** both pass `GRPC_LOADER_OPTIONS` and spread `GRPC_CHANNEL_OPTIONS`, using `AUTH_PACKAGE_NAME` / `AUTH_PROTO_PATHS` from `@synapsedesk/grpc-proto`.

### 6.3 Client adapters

Every gateway client **MUST** `extends BaseGrpcClient`, declare `serviceName`, resolve the stub in `onModuleInit()`, and route calls through `this.call(invoke, origin)`. That method supplies the deadline, translates `TimeoutError` → `GatewayTimeoutException` (504, naming the peer), and packs the metadata.

**MUST NOT** copy a bespoke `firstValueFrom(...)` into a client. Reuse an existing peer connection rather than opening a second one to the same service (`OtpModule` imports `AuthModule` for `AUTH_GRPC_CLIENT`).

#### Each layer owns one type vocabulary

A client speaks **proto**. A mapper turns proto into **DTO**. A service composes and returns **DTO**. The restriction is what makes each layer readable on its own, and it is enforced by imports rather than by discipline: a client that cannot import a DTO cannot drift into shaping a response.

| Layer | Returns | May import |
| :--- | :--- | :--- |
| `*-grpc.client.ts` | the generated proto message | `@synapsedesk/grpc-proto` — **never** `dto/`, **never** a mapper |
| `*.mapper.ts` | a REST/GraphQL DTO | proto types, DTOs, `packages/` bridges |
| `*.service.ts` | a DTO | the client and the mapper |
| `*.controller.ts` | whatever the service returned | the service — **never** a client, **never** a mapper |

**MUST** — a client method's signature names proto types on both sides. Its parameter is the request message and its return type is the response message; unwrapping one field (`response.backupCodes`) or accepting a request DTO is still coupling transport to REST.

**MUST** — every `*-grpc.client.ts` has a `*.service.ts` beside it, and the service is the only thing that calls it. A client with no service is a client whose consumer has to do the mapping.

**MUST NOT** — call a mapper from a controller. A controller routes: it binds the request, delegates once, and returns. A `toXDto(await this.client.x())` in a handler is the mapping layer leaking upward, and it is how two routes over the same RPC end up shaping the response differently.

**A pass-through service is acceptable and expected.** Most modules have nothing to compose, so their service reads as one-line delegations — that is the layer doing its job, not an empty one. It is also where the first piece of orchestration lands, and having it already there is what stops that logic appearing in a controller instead.

**A DataLoader answers the edge type, not the wire message.** A loader is the batching equivalent of a service, so `loaders.users.load(id)` returns the `…GqlDto` the schema declares and the mapping happens inside `createXLoader`. A loader that returns proto pushes the mapping into every `@ResolveField` that reads it — six of them for `UserSummary` alone — which is the same leak this section forbids, arriving through the one door the table does not name.

**Binding a request is not mapping a response.** A resolver may call `toPageQuery(args)`, which is why that function lives in `common/graphql/` and not in `common/mappers/`: turning arguments into a query is what a REST controller does with a query DTO. The prohibition is on shaping what comes *back*.

**A value that is not a response shape is not a DTO.** Tokens the controller needs for cookies (`accessToken`, `deviceToken`) belong in a service-layer result type named for what it is — `TwoFactorAuthenticateResult`, not `...Dto` — so a secret cannot reach a REST body by inheriting the wrong name.

### 6.4 Errors across the boundary

Services throw `RpcException({ code: status.X, message })`. The gateway maps:

| gRPC status | HTTP | Use for |
| :--- | :--- | :--- |
| `INVALID_ARGUMENT` / `FAILED_PRECONDITION` / `OUT_OF_RANGE` | 400 | bad input, wrong state |
| `UNAUTHENTICATED` | 401 | bad credentials |
| `PERMISSION_DENIED` | 403 | authenticated but not allowed |
| `NOT_FOUND` | 404 | missing resource |
| `ALREADY_EXISTS` / `ABORTED` | 409 | uniqueness, illegal transition |
| `RESOURCE_EXHAUSTED` | 429 | quota, OTP attempts exhausted |
| `UNAVAILABLE` | 503 | peer down |
| `DEADLINE_EXCEEDED` | 504 | peer too slow |

**An unmapped status becomes a 500 and is logged as a bug.**

**A refusal a client acts on carries a code, and no client reads the sentence.** The service throws it with `withRefusalCode` (`@synapsedesk/core`), which takes a `RefusalCode` from `packages/contracts/src/configs/refusal.config.ts` and the data that code is typed to carry; the gateway passes it on as `details.code`. A refused field is named in `details.fields`, which the gateway's `RequestValidationPipe` fills, so the sentence is written for a person and may be reworded. A new code needs a contract row with its status and data; `refusal-codes.spec.ts` fails without one, and `refusal-sentences.spec.ts` fails a web file that tests an error's sentence.

**A peer's answer that breaks its contract is a 502.** `requireProtoTimestamp`, `requireField` and the gateway's `requiredEnum()` throw `PeerContractError` (`packages/grpc-proto/src/mappers/peer-contract-error.ts`) when a field the peer must always set is missing, or an always-filled enum arrives as its zero value or an unknown number. The gateway's error filter answers 502 with the generic "A service sent an incomplete answer!" and logs the route and the field; the field never reaches the client (§8.4). The error knows no transport, so a gRPC service that uses the same helpers lets it surface as any unhandled `Error`.

### 6.5 proto ↔ domain conversion

Mappers live in `packages/grpc-proto/src/mappers/`, named per §12.1.

- `Timestamp` is `{ seconds, nanos }`. Use the mappers.
- ts-proto types every **message-valued** field as `T | undefined`. That is its convention, **not** permission to omit them. For a non-optional proto field use **`requireProtoTimestamp(v, 'field')`**, which throws `PeerContractError` naming the field (§6.4).
- Protobuf has no `null`; unset arrives as `undefined`. REST commits to `null`. Convert **deliberately, field by field, in the mapper** (`?? null`) so the JSON key set is stable for clients and OpenAPI.
- proto3's zero value means "omitted". An enum's `*_UNSPECIFIED` member **MUST** be rejected rather than defaulted to a real value.
- **A domain value going out (`toProto`) must be one the enum knows.** `enumBridge`'s `toProto` maps `null`, `undefined` and `''` to `*_UNSPECIFIED` and **throws** on any other value it doesn't know, naming the value and the allowed set. A stored value outside its contracts enum is a bug, and the call fails with that line in the service's log rather than crossing the wire as "none".
- **A proto enum coming in (`fromProto`) depends on the field.** Where the zero value means "none", it maps to `null` and the field is published nullable, with `null` in its `enum`. Where the field always has a value, a zero or unknown value is a **502** with the generic sentence, the field and the value going to the log only (`requiredEnum()` in the gateway's `common/grpc/required-enum.ts` throws `PeerContractError`, §6.4), and the field is published non-null. `openapi:check` refuses a nullable enum that doesn't list `null`.
- **Proto enum members are prefixed with the enum name** (`GENDER_MALE`, not `MALE`) — a hard protobuf constraint (§12). Domain enums stay unprefixed (`Gender.MALE`); the mapper pair is the only bridge.
- `UNRECOGNIZED` (-1) means a newer build sent a member this one doesn't know. On a field that always has a value it's the 502 above, so **a new enum member ships to its readers (the gateway, a consumer) before any writer sends it.**
- The two directions are **deliberately asymmetric** — see [ADR 0004](./decisions/0004-mappers-name-the-foreign-side.md).

---

## 7. Prisma & Data Access

**Every database gets its schema one way, production's: `db:apply`** ([ADR 0049](./decisions/0049-every-database-gets-the-production-schema-path.md)): the database check, `prisma migrate deploy`, then `schema-apply`. A schema change is `schema.prisma` plus its migration, written by `npm run db:migrate -w @synapsedesk/<service> -- <name>` from the shadow database alone (generated, not hand-written, for ordinary changes); CI fails when the two disagree. A local database can still be reset freely (`npm run db:reset`). **MUST NOT** put `prisma db push` in any script or setup: it skips the migrations, so the suites would stop testing them.

What Prisma cannot express — partial indexes, `CHECK` constraints, composite GIN over a `tsvector`, extensions — goes in the owning service's seeder DDL block (`services/*/src/modules/prisma/database.seeder.ts`, `applySchemaObjects`), as `CREATE … IF NOT EXISTS`, with a comment saying what invariant it holds. That method runs in the **deploy step**, not on application boot, and is not behind `SEED_ON_BOOTSTRAP` — the flag gates seed ROWS, and only auth-service has any. `db:apply` runs it after `migrate deploy`, here and in the `migrate` init container ([ADR 0043](./decisions/0043-the-cluster-shape.md)). **A database built by `prisma db push` has every table and none of these objects**, which would boot and serve and pass the seeder's `assertSchemaExists()` check (it counts tables); the database check refuses such a database, so reset it.

**Once a migration exists, it may expand or contract but not both** — a column is dropped in the release AFTER the one that stopped reading it, and a rename is add-copy-switch-drop across two ([ADR 0044](./decisions/0044-expand-and-contract-never-in-one-release.md)). Prisma has no down-migrations, so the only rollback this system has is `kubectl rollout undo` on the code, and that is safe only while the previous image's expectations are a subset of the current schema. Resetting freely stays true for a local database, which has no rollback to protect.

**That block is the list.** This section deliberately names none of them: it used to name two, and the seeders had grown to twenty-one — one of the two having never been applied at all (known-gaps row 5). A prose enumeration of database objects has nothing that fails when it drifts. See [ADR 0039](./decisions/0039-the-seeder-ddl-block-is-the-list.md).

### 7.1 Soft deletes

Soft-deletable: `organizations`, `departments`, `users`, `documents`, `tickets`.

- **Every** read **MUST** include `deletedAt: null`. There is no global Prisma filter.
- `DELETE` handlers set `deletedAt` + `deletedById`. Never `prisma.x.delete()` on these tables.
- `includeDeleted=true` is admin-only and gated by the matching `*.manage` permission.
- Credential child tables (`otps`, `password_reset_tokens`, `device_sessions`, `two_factor_backup_codes`) **do** hard-delete via `onDelete: Cascade`.

### 7.2 Uniqueness + soft delete — the trap

`@unique` is a **database-wide** constraint that knows nothing about `deletedAt`. So soft-deleting `alice@acme.com` **blocks re-registration of that address forever**, and "unique among active rows" **cannot** be expressed as `@unique`.

**Therefore:** for every unique field on a soft-deletable table, the service layer **MUST** own the check — query with `deletedAt: null`, decide, and handle the race (`P2002`) explicitly. Where "unique among active" is the real rule, use a **partial unique index** in migration SQL, as `user_departments` does for `is_primary`.

**But "unique among active" is not always the real rule, and the deciding question is: DOES THE ROW COME BACK?** Both answers appear in `auth-service`, and reading the trap in only one direction gets the other one wrong:

| | Restorable? | Index | Why |
| :--- | :--- | :--- | :--- |
| `organizations.slug` | **Yes** — `restoreOrganization` un-deletes a tenant in place and it keeps its slug | full `@unique` | The name must stay RESERVED while offboarded. A partial index would let a new tenant claim `acme` in the meantime, and the restore then fails — or worse, succeeds and leaves two live tenants answering one URL. |
| `subscription_plans.name` | **No** — a retired plan is never un-retired | partial, `WHERE deleted_at IS NULL` | Reuse is wanted. A full `@unique` would block ever creating another plan called "Pro", permanently, over a row every read filters out. |

Same trap, opposite conclusions. Ask whether anything un-deletes the row before choosing: a partial index on a restorable row is a restore that fails later, and a full `@unique` on a non-restorable one is a name burned forever.

**Adding a NOT NULL column to a SEEDED table is a backfill in its migration.** A grant column carries no `@default()` by design (every create answers "what does this get" at compile time), and a required column with no default can't be added to a table that already has rows. The catalog tables are seeded, so **every grant added from now on has this shape in its migration**: add the column with a temporary default, backfill the existing rows, then `DROP DEFAULT` so the column matches the schema. Every database runs the same migration, so it lands in all of them or fails in CI.

### 7.3 No enums in `schema.prisma` — ever

**MUST NOT** declare an `enum` block in any `schema.prisma`. Full reasoning: [ADR 0001](./decisions/0001-no-prisma-enums.md).

```prisma
// ✗ NEVER
enum InvitationStatus { PENDING  ACCEPTED  REVOKED  EXPIRED }
model UserInvitation {
  status InvitationStatus @default(PENDING)
}

// ✓ ALWAYS
model UserInvitation {
  /// InvitationStatus in @synapsedesk/contracts. Deliberately a String, not a
  /// Prisma enum — see development-conventions §7.3.
  status String @default("PENDING") @db.VarChar(50)
}
```

```ts
// packages/contracts/src/configs/auth.config.ts — the single source of truth
export enum InvitationStatus {
  PENDING = 'PENDING',
  ACCEPTED = 'ACCEPTED',
  REVOKED = 'REVOKED',
  EXPIRED = 'EXPIRED',
}
export const INVITATION_STATUSES = Object.values(InvitationStatus);
```

Because the database does not enforce the set, the service layer **MUST**:

- Validate at every write — `@IsEnum()` on the REST edge, the mapper on the gRPC edge.
- Prefer the **proto enum** as the outer gate wherever a value crosses the wire.
- Type the Prisma read side back into the domain enum at the mapper boundary (`row.status as InvitationStatus`).
- Validate the **transition**, not just the value, for any state machine.

**Values are `SCREAMING_SNAKE_CASE`, with no exceptions.**

#### `enum` or `as const`? Ask what the value IS

- **A persisted domain value gets an `enum`** — `InvitationStatus`, `AuditAction`, `NotificationChannel`. It is written to a column, crosses the wire as a proto enum, and the enum is the single declaration both ends read.
- **A key namespace or a wire-literal map gets `as const` plus a derived union** — `CACHE_SCOPES`, `REALTIME_EVENTS`, `CLIENT_EVENTS`, `GRPC_PEERS`. These are matched literally by a client or used to build a cache key, so the union must accept a plain string literal, which a TypeScript `enum` does not.

```ts
export const CACHE_SCOPES = { permissions: 'permissions', … } as const;
export type CacheScope = (typeof CACHE_SCOPES)[keyof typeof CACHE_SCOPES];
```

**MUST** — a `'a' | 'b'` union that appears in two signatures gets a name. `EntityScopeKind` exists because `entityScope()` and `entityFromParam()` both took it inline, and the second copy is the one that stops matching when a third entity appears.

### 7.4 Query hygiene

- `select` the fields you need. `SELECT *` on `users` drags `password_hash` and `two_factor_secret` into memory.
- Multi-write invariants go in `prisma.$transaction` (`OtpService.issue()` is the reference).
- Filter on the DB, not in JS. `expiresAt: { gt: new Date() }`, not fetch-then-filter.

---

## 8. Security

### 8.1 Hashing — pick by lookup pattern, not by habit

| Value | Hash | Column | Why |
| :--- | :--- | :--- | :--- |
| `users.password_hash` | **Argon2 / bcrypt** | VarChar(255) | Low-entropy human secret; slowness is the defense |
| `device_sessions.refresh_token_hash` | **SHA-256 hex** | VarChar(64) | `@unique`, looked up **by value** |
| `trusted_devices.token_hash` | **SHA-256 hex** | VarChar(64) | same |
| `password_reset_tokens.token_hash` | **SHA-256 hex** | VarChar(64) | same |
| `otps.code_hash` | **scrypt, salted** | VarChar(255) | Found via `(user_id, purpose)` index, **not** by value |
| `two_factor_backup_codes.code_hash` | **scrypt, salted** | VarChar(255) | Found via `user_id`, not by value |

**The rule:** a randomly-salted hash (bcrypt/Argon2) produces a different digest every time, so it can never be found by an indexed equality lookup. Any secret stored in a `@unique` column that arrives from the client and must be *found* therefore uses `hashToken()` (SHA-256) — those tokens are 256 random bits, and slow KDFs exist to protect *guessable* secrets.

The converse holds: `otps.code_hash` and `two_factor_backup_codes.code_hash` are not looked up by value, so they are free to use a slow KDF — and a 6-digit code is exactly the low-entropy case that warrants one. Both use `hashCode()` (scrypt, `N=2^14, r=8, p=1`, random 16-byte salt), which is what `VarChar(255)` was sized for: the stored string is `scrypt$N=…,r=…,p=…$<salt>$<key>`, carrying its own parameters so a later change can still read older rows.

`verifyCode()` reads both formats — a stored value with no `$` is a pre-scrypt SHA-256 digest, and backup codes issued before the switch stay valid for `BACKUP_CODE_TTL_DAYS`. It returns `false` on anything it cannot parse rather than throwing, because this runs where a throw would read as a server error on a merely wrong code.

Compare digests with `safeCompareHex()` or `verifyCode()`, **never `===`**.

### 8.2 Generating secrets

- `generateSecureToken()` — 32 bytes, `base64url`.
- `generateNumericCode(n)` — `randomInt` per digit, zero-padded. **Never `Math.random()`**, and never format a single `randomInt(0, 1e6)` — a leading zero gets dropped one time in ten.
- `generateBackupCodes(n)` — deduplicated via a `Set`.
- TOTP secrets are AES-256-GCM encrypted at rest, key stretched from `TWO_FACTOR_MASTER_KEY` via scrypt. The scrypt salt is fixed on purpose — the key must be reproducible across replicas.

### 8.3 Never log or return

`password_hash`, `two_factor_secret`, any `*_token_hash`, any `code_hash`, raw OTP codes, reset tokens, full email/phone in a pre-auth response.

Mask instead: `maskEmail()` (`a***e@acme.com`), `maskPhoneNumber()` (`+44******0123`).

### 8.4 Production silence

`NODE_ENV === 'production'` **MUST** gate:

- `AllHttpExceptionFilter` → `'Internal server error!'` instead of the real message.
- `PermissionGuard` → generic 403 instead of `Requires one of: …`.
- `LoggingInterceptor` → no per-request line. **Errors are always logged.**

New code following this pattern takes `isProduction` as a constructor arg — global filters/interceptors are built with `new` in `main.ts`, outside DI.

### 8.5 A model's output is UNTRUSTED INPUT

**It gets the same treatment as a request body:** parsed defensively, validated against a known set where one exists, defaulted toward *less* confidence, and never allowed to reach a `throw`. Every parse site returns a safe empty rather than raising. **A generation that produced unusable output still cost money and is still ledgered.**

It belongs here rather than in a RAG document because it is the input-validation rule with a different source. Parse-site defaults and the Markdown answer contract: [reference/ai-output-contract.md](./reference/ai-output-contract.md).

### 8.6 Enumeration & timing

- `POST /auth/password/forgot` always returns 202. Same for any "does this account exist" surface.
- Failed login **MUST NOT** distinguish "no such user" from "wrong password".

---

## 9. NATS Conventions

Subjects and payloads live in `packages/contracts/src/contracts/*.contract.ts` as **discriminated unions**. NATS is untyped on the wire: a publisher that renames a field fails *silently* — the message is delivered, the consumer reads `undefined`, and the email goes out saying "Hello undefined". Both ends importing the same declaration turns that into a compile error.

- Fire-and-forget for side effects, never request/response: `emit()` on the core transport, `JetStreamPublisher.publish()` on the durable subjects.
- **MUST NOT** `await` a notification publish in a request path.
- A new template means a new arm of `SendEmailCommand` with its own required `data` fields — **not** a `Record<string, unknown>` bag.
- Publishing services hold **no** Resend or Twilio credentials. Those belong to `notification-service` alone (the gateway's receiving key is a different key with a different scope).

**Two transports, and which one a subject uses is a decision, not a default.** `DURABLE_SUBJECTS` in `jetstream.config.ts` is the list; everything else is core NATS at-most-once. The rule for adding to it is [ADR 0041](./decisions/0041-durable-subjects-are-the-ones-with-nothing-to-reconcile-against.md): *prefer reconciliation where state exists, redelivery where it does not.*

- A durable subject **MUST** have a duplicate-safe consumer before it is made durable. At-least-once converts "lost" into "possibly twice", so promoting a subject in front of a consumer that cannot absorb a duplicate is a downgrade, not an upgrade.
- Publish dedupe (`Nats-Msg-Id` inside `duplicate_window`) and consumer idempotency (a unique index) defend **different** failures. A test of one does not cover the other, and they are easy to conflate — a test publishing the same body twice passes either way.
- A durable handler has **three** outcomes, not two. Rethrow a *transient* failure so the runner naks it; return for a malformed payload worth dropping; throw `UnprocessableMessage` for one that is unrecoverable but worth keeping, which parks it immediately. Retrying a failure that cannot succeed is the poison loop `MAX_DELIVER` exists to bound, entered deliberately.
- Redelivery needs **both** pacing mechanisms configured, because they cover different failures: `nak(ms)` for a handler that failed and said so, the consumer's `backoff[]` for one that died without answering. Setting only `backoff` leaves an explicit nak firing every retry in milliseconds — and it is accepted into the config and reported by `nats consumer info` while doing nothing, so it looks configured.
- No `backoff` entry may be shorter than a handler's slowest legitimate run: **each one replaces `ack_wait` for that attempt**, so a short entry redelivers a message still being processed.
- Nest's NATS transport is **core-only**. `@EventPattern` never sees a JetStream message; durable subjects are consumed by a `PullConsumerRunner` started in `main.ts`.
- Both **publishers and consumers** call `ensureStream`. A publish to a subject no stream captures fails with a 503, so a publisher that assumes someone else declared it loses everything published before that service boots.

---

## 10. Configuration

- Every env var **MUST** be declared in the service's `common/config(s)/env.validation.ts` Joi schema.
- Read with `getOrThrow<T>()`, never `process.env.X` in application code, and **read once in the constructor** into a `private readonly`.
- Magic numbers and literal unions go in a topic-named `common/config(s)/<topic>.config.ts`, not inline. Cross-service values go in `packages/contracts/src/configs/<topic>.config.ts`.
- `.env` is git-ignored. **Every service MUST ship an `env.example`** (plus `serviceAccountKey.json.example` where applicable).
- The only pre-`ConfigModule` `process.env` reads are in `main.ts`, where transport options are computed before DI exists.
- **The variables every service reads have one set of rules,** in `@synapsedesk/nest-common`; a service's schema takes them from there and adds its own. A guard compares each variable's rule across the services, so `REDIS_DB` can't be an integer in one and anything in another.

---

## 11. Error Handling & Logging

- `formatErrorMsg(err)` normalizes anything throwable to one trailing `!`. Use it rather than `err.message`, which is `undefined` for non-`Error` throws.
- One `Logger` per class: `private readonly logger = new Logger(Foo.name)`.
- Levels: `debug` = dev aid; `warn` = suspicious but handled; `error` = a bug or failed dependency, with the stack.
- Security-relevant events **MUST** be logged at `warn` or above *and* written to `audit_logs`.
- **Work a handler doesn't wait for is started with `inBackground(promise)`** (`@synapsedesk/nest-common`), never a bare `void promise`. A Node service's process ends as soon as its shutdown steps return (`exitAfterShutdown(app)`, in place of `enableShutdownHooks()`), exit 0 or 1 when a step failed, so a bare promise is cut off mid-write. Shutdown waits for background work for up to 15 seconds, then warns how much it cut.
- **A shutdown has one deadline, five seconds under the grace the platform gives.** The steps of a phase close side by side; at `SHUTDOWN_DEADLINE_MS` (40 s, under `STOP_GRACE_MS`, 45 s, both in `packages/nest-common/src/shutdown/shutdown.coordinator.ts`) the run is cut, the process exits 1, and the log says `Shutdown cut off after 40000 ms, unfinished: <phase:step,…>`. A resource registers its own step beside its code. `shutdown-grace.spec.ts` holds Kubernetes' and Compose's grace for each Node service to the constant.
- **A consumer that catches its own failure and logs it has acknowledged the message.** A handler behind a durable subject finishes what it can, then throws naming what it missed, so the redelivery reaches only that ([ADR 0056](./decisions/0056-ticket-events-that-make-a-notification-are-durable.md)).
- **MUST NOT** swallow an error to satisfy a type. If it is genuinely ignorable, comment why (`GuestGuard`'s `catch` is the reference).

---

## 12. Naming & Layout

| Thing | Convention | Example |
| :--- | :--- | :--- |
| File | `kebab-case.<role>.ts` | `jwt-auth.guard.ts`, `user.mapper.ts` |
| Gateway gRPC adapter | `<peer>-grpc.client.ts` | `otp-grpc.client.ts` |
| Service gRPC entry | `<domain>-grpc.controller.ts` | `users-grpc.controller.ts` |
| Scheduled job | `<subject>-<verb>.job.ts` | `invitations-expiry.job.ts` |
| Seeder | `<scope>.seeder.ts` | `database.seeder.ts` |
| Wire ↔ domain mapper | `<entity>.mapper.ts` | `user.mapper.ts` |
| **Mapper, outbound** | **`to<ReturnTypeName>`** — destination type's name verbatim, suffix included | `toTicketResponseDto`, `toProtoTimestamp` |
| **Mapper, inbound** | **`from<InputTypeName>`** — the *source* type's name, verbatim | `fromProtoGender`, `fromProtoOrgStatus` |
| Mapper, inbound + required | `require<InputTypeName>` — throws where `from*` would return `undefined` | `requireProtoTimestamp` |
| REST DTO | `dto/rest/<name>.dto.ts` → `<Name>Dto` | `ticket-response.dto.ts` → `TicketResponseDto` |
| GraphQL DTO | `dto/graphql/<name>.gql-dto.ts` → `<Name>GqlDto` | `ticket-response.gql-dto.ts` → `TicketResponseGqlDto` |
| GraphQL schema type | Class name **minus** `ResponseGqlDto`, set explicitly in `@ObjectType('…')` | `TicketResponseGqlDto` → `Ticket` |
| Resolver | `<module>.resolver.ts`, at the module root beside the controller | `tickets.resolver.ts` |
| DataLoader | `common/graphql/loaders/<entity>.loader.ts` | `user-summary.loader.ts` |
| NATS payload types | `*.contract.ts` | `notification.contract.ts` |
| `.proto` file | `lower_snake_case.proto` — **underscores, not hyphens** | `two_factor.proto` |
| proto package | `synapsedesk.<service>`, no version suffix (§6.1) | `synapsedesk.auth` |
| proto directory | Mirrors the package, dots → slashes | `proto/synapsedesk/auth/` |
| proto enum member | `<ENUM_NAME>_<VALUE>` — **required** | `GENDER_MALE`, `OTP_PURPOSE_UNSPECIFIED` |
| Class | `PascalCase` + role suffix | `PermissionGuard` |
| DI token | `SCREAMING_SNAKE` `Symbol` | `AUTH_GRPC_CLIENT` |
| Metadata key const | `SCREAMING_SNAKE_KEY` | `PERMISSION_KEY` |
| Permission code | `target.action` | `ticket.assign.self` |
| DB table / column | `snake_case` via `@map` | `refresh_token_hash` |
| Prisma field | `camelCase` | `refreshTokenHash` |
| Enumerated column | `String @db.VarChar(50)` — **never** a Prisma `enum` (§7.3) | `status String @default("PENDING")` |
| Enum value | `SCREAMING_SNAKE`, stored verbatim | `SUSPENDED_PAST_DUE` |
| NATS subject | `dot.separated.lowercase` | `notification.email.send` |
| Audit action | `SCREAMING_SNAKE` past tense | `PASSWORD_RESET_COMPLETED` |

**Proto enum members are prefixed because protobuf uses C++ scoping** — enum values are *siblings* of their type, so they must be unique across the whole **package**. Two enums both declaring a bare `UNSPECIFIED` is a hard compile error. `buf lint`'s `STANDARD` ruleset catches it before protoc does.

### 12.1 Two protocols, one module

```txt
modules/<module>/
├── <module>.controller.ts        REST
├── <module>.resolver.ts          GraphQL — same level, not under a graphql/ subtree
├── <entity>.mapper.ts            BOTH protocols' mappers, one file
├── <x>-grpc.client.ts
└── dto/
    ├── rest/     <name>.dto.ts
    └── graphql/  <name>.gql-dto.ts
```

- **In `dto/graphql/`, the DECORATOR decides the name.** An `@ObjectType` is an output shape: it ends `ResponseGqlDto` and lives in `<entity>-response.gql-dto.ts`. An `@InputType` or `@ArgsType` is an input: it never carries `Response` and never lives in a `-response` file. The decorator is the only reliable signal — a class named `…Page` or `…Payload` is still an output, and GraphQL will not let one class be both.
- **Requests and responses live in different files.** `<entity>.dto.ts` holds what a route ACCEPTS; `<entity>-response.dto.ts` holds what it RETURNS, and every class in it ends `ResponseDto`. The split is what makes "does this class get validated?" answerable from the import line: a `ValidationPipe` runs on request DTOs and never on response ones, so the two need opposite things from their decorators (§5.2), and a response class sitting in the request file invites both mistakes — validators nobody runs, and a request field nobody validates. `dto-naming.spec.ts` enforces BOTH halves — the suffix, and the file a response class is filed in.
- **The suffix carries the protocol, not just the folder.** Two files with one name in two folders are ambiguous in an import line and in editor search.
- **Both protocols' mappers live in one `<entity>.mapper.ts`** — putting the wire→REST and wire→GraphQL conversions side by side is what makes a divergence between them visible.
- **`to<ReturnTypeName>` / `from<InputTypeName>` always name the FOREIGN side.** `toUser` is the version this rule exists to prevent. Full reasoning: [ADR 0004](./decisions/0004-mappers-name-the-foreign-side.md).
- **A GENERIC wrapper return type does not resolve, and `to<Entity>PageDto` is the convention that grew in its place.** `PaginationResponseDto<DocumentResponseDto>` has no single name to carry verbatim, so the rule above has no answer for it — and thirteen files independently reached the same one. Written down because a scan applying the rule literally reports every one of them, and a guard that reports thirteen false positives is a guard somebody switches off. `mapper-naming.spec.ts` exempts a return type containing `<` for exactly this reason.
- **An ARRAY return pluralizes the type's name, not the suffix**: `SimilarTicketResponseDto[]` is `toSimilarTicketResponseDtos`, never `toSimilarTicketDtos`. Dropping `Response` is the common way this rule fails, because the shorter name reads perfectly well and stops identifying what it returns.
- **`mapper-naming.spec.ts` enforces all of this**, scanning `*.mapper.ts` from the CODE toward the rule. Six violations reached `main` before it existed and every one was found by somebody happening to open the file — a reviewer sees the mapper in their diff and nothing reads the rest.

### 12.2 REST and GraphQL DTOs share nothing

**No inheritance, no shared parent, no `base/` folder.**

`@Field()` is not inherited from an undecorated property. A field added to a REST parent is inherited, typed, and **absent from the GraphQL schema**, with the compiler silent and every test passing.

Two independent classes, paired by a contract spec (`<name>.contract.spec.ts`) that compares field names and checks `@Field({ nullable })` against the REST DTO's `| null`. A divergence becomes a test failure naming the field, instead of a schema that quietly lacks it.

**One import to get right:** `PickType` / `OmitType` / `PartialType` exist in **both** `@nestjs/swagger` and `@nestjs/graphql`. Building a GraphQL type with the Swagger version produces a class with **zero fields** in the schema, and nothing errors at build time.

### 12.3 Docblocks vs comments — they are different tools

| | Docblock `/** */` | Comment `//` |
| :--- | :--- | :--- |
| **Answers** | What is this, how do I use it? | What must I not get wrong *here*? |
| **Audience** | The caller — reads it on hover, never opens the file | Whoever edits this line next |
| **Contains** | Description, usage, `@example`, `@param`/`@returns`/`@throws`, links to related symbols | A trap, a non-obvious constraint, a reason this line is not the obvious one |
| **Sits on** | The declaration — function, class, method, type, constant | The statement or expression it is about |

**MUST** — every exported symbol gets a docblock whose **first line says what it is**, in one sentence.

**MUST NOT** — put change history, migration notes, or "why this approach and not that one" in a docblock. That belongs in the commit message, the PR, or an ADR in [`decisions/`](./decisions/). A reader hovering a function wants its contract, not its biography.

**SHOULD** — put a genuine trap at the line it applies to, as a `//` comment, short enough to read in one pass.

**MUST NOT** — start a doc line with a bare `@`. TypeScript's JSDoc scanner opens a block TAG at any `@` preceded by whitespace, so `@grpc/proto-loader` or `@UseGuards(…)` ends the description there and turns the rest into a tag nobody declared — measured: `GRPC_LOADER_OPTIONS` had no description at all, and three decorators stopped at the colon introducing their own examples. Backtick it (`` `@UseGuards(…)` ``), which is correct anyway since a package name or a decorator IS code. Fenced blocks, indentation and moving the `@` mid-line do NOT help — only a non-whitespace character before it does. Prisma `///` docs are copied into the generated client, so the same rule binds there. `jsdoc-tags.spec.ts` enforces this.

**MUST NOT** — write a `/** */` where POSITION makes it attach to something other than what it describes. A docblock binds to whatever declaration follows it, and the failure is always the same shape: the text looks attached, is not, and the file reads as thoroughly documented while the symbol has nothing. Three instances, one rule:

- **Between a DTO property's decorators and its name.** The Swagger plugin runs with `introspectComments` and takes the LEADING comment, so a block below the decorators never reaches the published spec. `AcceptInvitationDto.deviceName` shipped with no description at all this way. A note about why a decorator is present or absent is a trap, so it belongs at that decorator as `//`; what the FIELD is belongs above them all. `dto-docblock.spec.ts` enforces this one.
- **Above a GROUP of enum members.** It attaches on hover to the first member alone — quietly documenting one while claiming four. Describe the group in `//`, and give any member that needs its own contract its own block.
- **Above a section banner rather than the declaration below it.** Inserting a `// ---- Section ----` header between a docblock and its method orphans the block and leaves the method undocumented; both halves still look right in the diff. Put the banner above the docblock, never between it and what it documents.

The test in all three: read what comes IMMEDIATELY after the closing `*/`. If it is not the thing the text describes, the block is misplaced.

**Keep it proportional.** A one-line constant gets one line. A function with a subtle contract gets a paragraph and an `@example`. Length is earned by the caller's need to know, not by how interesting the implementation was.

```ts
// GOOD — docblock describes; comment warns; neither narrates history.
/**
 * Parses a query-string flag into a real boolean.
 *
 * Accepts `true` / `false` (boolean or string, any case) and `'1'` / `'0'`.
 * Anything else is returned unchanged so the `@IsBoolean()` beside it produces
 * a 400 naming the property.
 *
 * @example
 * // ?includeDeleted=1   -> true
 * // ?includeDeleted=yes -> 400
 */
export const ToBoolean = () =>
  Transform(({ value }: { value: unknown }) => {
    // Not `@Type(() => Boolean)`: it resolves the string 'false' to true.
    ...
  });

/** Longest file name a presign DTO accepts. */
export const MAX_UPLOAD_FILE_NAME_LENGTH = 255;
```

```ts
// BAD — a constant carrying an essay, and the warning is nowhere near the code.
/**
 * The longest file name a presign DTO accepts.
 *
 * A bound, not a contract, and the distinction is the one
 * MAX_ATTACHMENT_FILE_NAME_LENGTH already draws. That constant matches
 * message_attachments.file_name's VarChar(255) — two places that must agree...
 * Same value today, deliberately separate: widening the attachments column
 * should not silently widen an unrelated upload route.
 */
export const MAX_UPLOAD_FILE_NAME_LENGTH = 255;
```

---

## 13. Testing

| Layer | Proves | Database | Runs in |
| :--- | :--- | :--- | :--- |
| **Unit** | One class's logic in isolation — branches, edge cases, error paths | Never real; `PrismaService` is a mock | `*.spec.ts` beside the source |
| **E2E — auth-service** | A service's Prisma queries against a **real** Postgres — tenant scoping, soft-delete filters, partial unique indexes, transactions | Real, reset between tests | `services/auth-service/test/*.e2e-spec.ts` |
| **E2E — api-gateway** | The gateway's full HTTP stack — guards, pipes, filters, interceptors, cookies, the envelope | None (gateway owns no database) | `services/api-gateway/test/*.e2e-spec.ts` |

**"E2E" covers both**: no mock stands between the test and what a real request actually does inside that service.

**Both e2e suites run with `--runInBand`, always** — auth-service's shares one Postgres database, the gateway's shares one bound HTTP port. Parallel workers racing on either produce the "fails only sometimes, never under a debugger" symptom. Bake it into the npm script, not into someone's memory.

**Test output is results, not logs.** Two setup files hold it, in every Jest project, unit and e2e alike. `packages/testing/src/quiet-logs.ts` switches Nest's logger off for the run — including the error lines Nest's testing logger would still print. `packages/testing/src/no-console.ts` fails a test that calls `console.error`, `console.warn` or `console.log`, naming the call; a test that expects a console line spies on it and asserts it, which also keeps it quiet. `TEST_LOGS=1` lets both through. One allowance exists, for a line we don't own: storage-service's e2e accepts firebase-admin's `credentials` deprecation warning, and fails a file where it doesn't appear, so the allowance goes when the upstream fixes it (`services/storage-service/test/utils/expected-console.ts`). Assert on what the code returns, sends or records, never on what it printed.

### 13.1 Naming

- **Files.** `*.spec.ts` (unit), `*.e2e-spec.ts` (either e2e flavor — the directory says which).
- **Jest configs.** `jest.config.ts` (unit) and `jest.e2e.config.ts` (e2e), per service. Same filename in both services on purpose; `displayName` (`'auth-service:e2e'`) disambiguates in output.
- **npm scripts.** Split per service — each needs different setup that can't share one `dotenv -e` invocation.
- **Bootstrap symbols.** `bootstrapE2eTest()` returning an `E2eFixture`, in each service's `test/utils/bootstrap.ts`.

```ts
describe('Auth core (e2e)', () => { … });                       // auth-service suite
describe('Auth at the HTTP boundary (e2e)', () => { … });       // gateway suite, same module

it('5. two CONCURRENT identical registrations leave exactly one row', async () => { … });
it('15. REPLAY of a spent token revokes the entire family', async () => { … });
it('a locked account cannot log in', async () => { … });        // unnumbered
```

- Top-level `describe` names the area under test and the layer — **no document reference**. Working documents are deleted once their work ships, so a `§X.Y` in a test title becomes a pointer to nothing. **Nest one `describe()` per method or route** so a `describe > describe > it` chain alone tells you what broke.
- **Number, then a period, then the sentence** — `5. …`, not `Test 5:`. The number orders cases within a suite and gives a failure a stable handle; an unnumbered case is simply one nobody needed to reference.
- **State the invariant, present tense, no "should."**
- **One word in CAPS for the condition that makes this case worth its own test** — `CONCURRENT`, `REPLAY`, `ONLY`, `NEITHER`, `BEFORE`.

### 13.2 Unit tests — mock everything but the class under test

```ts
const module: TestingModule = await Test.createTestingModule({
  providers: [
    UsersService,
    { provide: PrismaService, useValue: mockDeep<PrismaService>() },
    { provide: AuditPublisher, useValue: { emit: jest.fn() } },
  ],
}).compile();
```

- **Mock at the boundary the class actually calls** — `PrismaService`, not repository methods that don't exist in this codebase.
- **Never mock the class under test**, and never mock a pure function (`normalizeEmail`, `hashToken`, the mappers) — call the real one.
- `afterEach(() => jest.clearAllMocks())`.
- Every suite opens with a `should be defined` smoke test listing every injected collaborator.

### 13.3 E2E (auth-service) — real Postgres, reset between tests

**Point at a dedicated test database, never the dev one.** `services/auth-service/.env.test` sets `DATABASE_URL` to a separate database. A suite that can reach the developer's own data is one typo away from truncating it. The same holds for the broker: every `.env.test` sets `NATS_URL` to `nats-test` (port 24222), the e2e suites' own throwaway broker, which each run clears first; a suite on the dev broker consumes the dev stack's messages and deletes its durables.

```ts
export async function bootstrapE2eTest(): Promise<E2eFixture> {
  const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const prisma = app.get(PrismaService);

  // Called explicitly, not via OnApplicationBootstrap: a bare TestingModule does
  // not reliably fire Nest's lifecycle hooks. It applies the partial unique
  // indexes and seeds permissions + system roles — skip it and a test asserting
  // users_org_email_key rejects a duplicate passes for the wrong reason.
  await app.get(DatabaseSeeder).seed();

  return { prisma, app };
}
```

**Two reset strategies. Pick by whether the service has seeded rows that must survive.**

*TRUNCATE an explicit table list* — for services whose tests own every row (`ingestion-service`, `ticket-service`). Drain the queues **first**, with `obliterate` rather than `drain`: `drain` leaves ACTIVE jobs running, and an active job is exactly the one about to write to the table you are emptying.

```ts
await Promise.all(queues.map((queue) => queue.obliterate({ force: true })));
await prisma.$executeRawUnsafe(`TRUNCATE TABLE "document_chunks", "ingestion_jobs", … RESTART IDENTITY CASCADE`);
```

*DELETE child-to-parent* — for `auth-service`, which **must** preserve seeded rows. Two reasons, neither stylistic:

- `RolesService` memoizes the four global system role ids for the process lifetime. Wiping and re-seeding mints new ids the memo does not know about, and the next registration fails with *"Expected 1 records to be connected, found only 0"* from inside `tx.user.create`.
- `TRUNCATE organizations CASCADE` takes `users` with it **in full** — CASCADE truncates every referencing table, not just matching rows — including the Super Admin and the system user.

```ts
await prisma.$transaction([
  // `deleted_by_id` is ON DELETE RESTRICT and points the WRONG WAY for a sweep:
  // an organization references the user who soft-deleted it, and that user
  // references the organization. No ordering satisfies both — clear them first.
  prisma.$executeRawUnsafe('UPDATE organizations SET deleted_by_id = NULL'),
  …
  prisma.$executeRawUnsafe('DELETE FROM device_sessions'),
  prisma.$executeRawUnsafe('DELETE FROM otps'),
]);
```

Rules that hold for both:

1. **Run it in `beforeEach`, not `afterEach`** — a failure's data survives for inspection instead of being erased by the next passing test.
2. **`RESTART IDENTITY`** where you truncate — irrelevant to `gen_random_uuid()` keys, but stops silent id drift the moment any table gets a sequence.
3. **Rows that are not tenant data still leak between tests.** `job_runs` carries `consecutive_failures` forward; `billing_events` survives an org delete via `ON DELETE SetNull` and re-collides on event id. Clear both explicitly.
4. **Never point a suite at the dev database or the dev broker.** `.env.test` sets a separate `DATABASE_URL` and `NATS_URL`.

**Every domain gets a factory, not inline object literals** — one file per entity, `test/factories/<entity>.factory.ts`:

```ts
let uniqueIndex = 0; // Module-scoped: increments across the whole suite run, so two
                     // calls in one test never collide on a @unique column.

export function buildUser(overrides: Partial<CreateUserInput> = {}): CreateUserInput {
  uniqueIndex++;
  return {
    organizationId: overrides.organizationId ?? faker.string.uuid(),
    email: overrides.email ?? `user${uniqueIndex}.${faker.internet.email()}`,
    fullName: overrides.fullName ?? faker.person.fullName(),
    passwordHash: overrides.passwordHash ?? null,
    ...overrides,
  };
}
```

- **Every field has a valid default**, so a test about locking need not invent an email, a name and a tenant.
- **Every field is overridable.**
- **The uniqueness counter is mandatory** wherever the entity has a `@unique` or partial-unique column.

### 13.4 E2E (api-gateway) — the gateway's stack, with the peer stubbed

Register the **exact same** global filters/interceptors/pipes `main.ts` does. A suite that skips `ValidationPipe` and asserts a 400 is asserting on code that never runs in production.

```ts
export async function bootstrapE2eTest(overrides?: (b: TestingModuleBuilder) => void) {
  const builder = Test.createTestingModule({ imports: [AppModule] });
  overrides?.(builder);

  const app = (await builder.compile()).createNestApplication();
  app.use(cookieParser());
  app.useGlobalFilters(new AllHttpExceptionFilter(false));
  app.useGlobalInterceptors(new LoggingInterceptor(false), new TransformInterceptor(app.get(Reflector)));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));

  await app.init();
  return { app };
}
```

**Override the gRPC client provider, not the network call** — never require a live `auth-service` process:

```ts
const { app } = await bootstrapE2eTest((builder) =>
  builder.overrideProvider(AUTH_GRPC_CLIENT).useValue({ getService: () => authGrpcStub }),
);
```

**Use a `supertest` agent to carry cookies across a multi-step flow**, and assert the FLAGS, not just the status — a 200 with the wrong branch of `settleLogin()` taken is a passing test hiding a broken login:

```ts
const agent = request.agent(app.getHttpServer());
const loginRes = await agent.post('/api/v1/auth/login').send(loginDto).expect(200);

const cookies = loginRes.get('Set-Cookie') ?? [];
expect(cookies.some((c) => c.startsWith(`${accessCookieName}=`) && c.includes('HttpOnly'))).toBe(true);
expect(cookies.some((c) => c.startsWith(`${twoFaCookieName}=`))).toBe(false);
```

**Assert on the envelope**, not the raw body (§5.1). A test reaching into `res.body.data` without checking `res.body.success` will pass on an error response that happens to carry a `data` key.

### 13.4b The contract harness — the gateway as a process

`test/gateway-contract/` starts the **built** gateway as a separate process, puts real gRPC servers behind it (generated from the same `.proto` files it loads) and asserts only what a client can see: status, envelope, headers, cookies, socket frames, published NATS messages, the metrics port.

**Which suite a behavior belongs in:**

| The behavior is about | Suite |
| :--- | :--- |
| a wire fact — a header, a cookie flag, an envelope field, a frame, a metric name | `test/gateway-contract/` |
| routing, guards composing, DI wiring, a mapper's shape | `services/api-gateway/test/` (13.4) |
| several real services together | `test/system/` |

Two things follow from "as a process". It boots the build, so `npm run test:contract` builds first — a source edit tested against the previous build passes for the wrong reason. And it has no handle inside the gateway: a peer is programmed by answering its RPC, never by `overrideProvider`, and an assertion about an outgoing call reads the peer's **recording** of the request and its metadata.

**A cookie is asserted as an attribute set, never as a header string.** `parseSetCookie` in `client.ts` is what a cookie row reads: the name, the value and the attributes a value we authored — `Max-Age`, `Path`, `HttpOnly`, `Secure` — exactly, `SameSite`'s casing loosely, and attribute order and the `Expires` date not at all. Those three are the serializer's to choose, so a row that pins them pins the library rather than the contract. A clear is the semantic form: empty value **and** (`Max-Age=0` **or** a past `Expires`) **and** the `Path`, `HttpOnly` and `SameSite` it was set with, since a browser only replaces a cookie whose path matches.

**A cached lookup hides its own absence from any row that does not use a cold
key.** The lifecycle gate's status read is cached in Redis for 30 seconds, so a row reusing an organization id another suite has already touched cannot tell whether the gateway asked at all: a gateway with no gate would pass every such row that programs the peer's answer. A row that means to prove a lookup happens needs an id nothing else has warmed, and an assertion that the peer was called.

**A row that sends a valid request cannot see a guard that runs late.** Every contract row sends an otherwise-valid call, so an ordering defect — a body validated before the session is checked, a permission refused after the body is read — is invisible to all of them. The complement is a sweep: **send an invalid
request as the weakest caller a route allows, to every route, and require the
refusal to be the guard's** — the 401 or 403, never the body's 400. Run it with a fresh subject and a fresh tenant per call — a cached tenant status or a spent quota decides the answer otherwise, and the sweep measures the cache instead of the route.

**State a row writes is shared by every suite that reads it — and so is state
it spends.** Not just cache keys but the values in them, and not just values but quota. A row that writes `FROZEN` into the shared status cache changes what later suites see; two rows sharing a fixture id share its cached entity; and a row acting as a user that other suites also act as spends that user's rate limit, so a full run fails where a subset passes. **A fresh subject per row** is the fix for all three. Where a limit is keyed by address rather than subject, a row cannot vary it — say so in the spec's header rather than leaving the dependence unstated.

**A row declares the API tag it exercises**, and `declared-tags.contract-spec.ts` proves every published API has one.

**A wire behavior belongs in a row here**, not only in the in-process e2e suite: this suite reads the gateway the way a client does, from outside the process.

### 13.5 What never gets mocked, and what always does

| Always mock | Never mock |
| :--- | :--- |
| `PrismaService`, in **unit** tests only | `PrismaService`, in either e2e suite — the point is the real database |
| The gRPC peer (`AUTH_GRPC_CLIENT`), in the **gateway's** e2e tests | The gRPC peer, in **auth-service's** e2e tests |
| `AuditPublisher`, `NotificationPublisher` — NATS side effects nothing asserts on | Pure functions: `normalizeEmail`, `hashToken`, `safeCompareHex`, every mapper |
| Wall-clock time, when a test depends on `expiresAt` (`jest.useFakeTimers()`) | The class actually under test |

### 13.6 Every mocked RPC needs an owner test

1. **The service that OWNS an RPC tests it against the real database**, even when every caller mocks it.
2. **A scheduled job with no test is the same bug with a worse failure mode.**

`tsc` will not catch this: a Prisma `where` naming a nonexistent column is normally an excess-property error, but a **conditional spread** — `...(x ? { y } : {})` — suppresses that check. See [ADR 0002](./decisions/0002-every-mocked-rpc-needs-an-owner-test.md).

### 13.7 The cross-service contract test

One suite, run in CI, that boots the **real** auth-service gRPC server (in-process, real Prisma against the test database) and a **real** `@grpc/grpc-js` client against it — no stub on either side — and drives one request through each RPC. This is what catches a proto regenerated on one side and not the other before a deploy does.

### 13.8 Source scans — what they can prove, and when they are the only option

A **source scan** is a test that reads the tree — the shape used by `limit-comparison.spec.ts`, `default-branch-pairing.spec.ts`, `mapper-naming.spec.ts` and `analytics-window.spec.ts`. It proves that text **exists**, never that it **runs**. That single limit decides where it belongs.

Before writing one, ask **what the property actually is**:

| Property | Guard |
| :--- | :--- |
| **Testable per instance, quantified over ALL instances** | **Both.** The test covers a site; the scan covers the "every". |
| Has no runtime expression at all | **The scan is the only guard.** |
| Has a runtime expression; the scan stands in for a test | **Incomplete — write the test and drop the scan.** |

**The first row is the common case here, and the one where the proxy creeps in:** it is easy to pick the instance, write a scan for it, and end up with neither guard. `limit-comparison.spec.ts` is the clean example — *"this site refuses a `NaN` limit"* is testable at any one of seven call sites, while *"every site, including the one added next year"* is not testable at all. Write both; they guard different things.

**The second row is why scans exist.** `FREE_TIER_ENTITLEMENTS` referencing `MAX_DOCUMENTS_PER_TENANT` rather than the literal `100_000` has **no runtime expression** — measured, the two are indistinguishable until the constant moves, which is the moment nobody is looking. Same for *"the mapper branch was deleted"*: both arrangements put identical bytes on the wire. No test can be written that fails today, so the scan is not scaffolding — it is the guard.

**The third row is the ceiling.** Measured: `if (false && days > maxRangeDays)` still matches a source pattern looking for that comparison. A scan cannot see that the text does not run, so a behavioral property guarded only by a scan is guarded only in appearance. `analytics-window.spec.ts` moved OUT of this row when the two windows were unified: sharing `parseAnalyticsRange` made *"both windows resolve identically"* true by construction, and what was left to guard — *"neither service has grown a local copy back"* — has no runtime expression. The replacement is better because the property changed underneath it.

**Every scan MUST carry its own vacuity guards**, because the failure mode of a scan is silence:

- **A corpus floor.** A walk over zero files reports exactly what a clean repo reports. Assert the file count, and name one file that must be in it.
- **A pattern-fires test.** Assert the detector matches the shape it was written for, and does NOT match the corrected form. Without it, test 2 passes for a regex that matches nothing.

---

### 13.9 Verify a mechanism at the mechanism, not at its neighbor

A comment describes **its own half of a boundary** and is silent about the half that produces the behavior. That is not carelessness — it follows from the architecture — which is why reading one side carefully still gets the mechanism wrong. Four examples, all found by review rather than by tests:

| Claim, read from one side | What the other side did |
| :--- | :--- |
| a lazy initializer is memoized | it assigns **only on success**, so a failed load retries every call |
| the inbound-mail relay "reports rather than retries" a 401 | it `throw`s, and throwing is what made its host retry |
| the at-cap path skips fusion | `reciprocal_rank_fusion` is called on **both** branches |
| a page that parsed is a page that indexed | the chunker drops it again at a **second, smaller** bar |

Two rules follow, and they are cheap:

- **Read the component you are not currently thinking about.** The mechanism usually lives at the boundary between two of them.
- **Follow the failing path, not the happy one.** A lazy initializer *looks* memoized because on success it is; a boot-time check *looks* once-per-process because on success it is; an error branch is unreachable when nothing is wrong. The failing path is also where the reader ends up — nobody consults a flow document or a docblock when things are working.

**This is a different failure from the counting rule** (strip comments before counting anything over source, §13.8). That one catches a miscount; this one catches a correct count of the wrong thing.

Applies to documentation as much as to tests: `docs/reference/flows/` carries the same two rules in its own conventions list, scoped to flow documents.

---

### 13.10 Mutation testing — do the rows notice a changed line

`npm run mutation:<package>` (StrykerJS, `stryker.config.mjs`) runs one package's own Jest suite against every small edit of its source and lists the edits no row noticed. It covers `contracts`, `client-logic`, `core` and `nest-common`; the weekly `mutation.yml` workflow runs each in full and fails one under its floor.

1. **Read a survivor before writing a row for it.** It is one of: a weak or missing test; an equivalent edit nothing can observe; noise (a log sentence, UI copy, unit arithmetic); dead code; a real bug; or code another suite asserts. Only the first gets a row here. Dead code is deleted, and a bug is fixed in its own commit with a row that fails without the fix.
2. **A row asserts behavior a caller can see.** Never write a row whose only purpose is to restate a constant so a mutant dies; leave it a survivor.
3. **If writing the row shows the code is wrong at that edge, stop.** Do not assert the wrong behavior to raise the score.
4. **What is left out of `mutate` carries its reason in the config**, and for code only a service e2e exercises, the name of that suite, checked by flipping a condition by hand and watching the suite fail. No `Stryker disable` comments in source.
5. **A floor sits just under the last measured score and only goes up.**
6. **It is a heavy run**: nothing else running, and available memory checked first. Use `--force` after spec files are added or moved, and clear `reports/mutation/<package>/incremental.json` when `mutate` changes; the incremental result is wrong in both cases.

Mutation testing does not replace sabotage. Guards, e2e rows and screen baselines are still proven by breaking the thing they protect by hand and restoring it by hash.

## 14. Definition of Done (pre-PR checklist)

### 14.0 Run the machine checks first

Half this list is mechanically decidable, and a human re-reading a diff is the least reliable way to decide it. Run these before reading the boxes below — **in this order**, because each one's failure makes the next one's output meaningless:

```bash
npm run typecheck        # a type error makes every later result noise
npm run lint             # includes lint:models — the model-literal scan
npm run format:check
npm run proto:lint       # only if any .proto changed
npm run proto:breaking   #   "     "   — reviewed, not just green
npm run openapi:check    # builds the gateway with its libs, then compares docs/reference/openapi.json
npm run test             # unit
npm run test:e2e         # the suites for the services you touched
```

`npm run check` runs `lint`, `lint:py`, `format:check`, `typecheck` and `typecheck:py` in one command — convenient, but in a different order and without the tests, so it does not replace the list above.

`openapi:check` runs the turbo build itself: the export reads the BUILT gateway and the libraries' own `dist/`, and a stale build cannot be told from a fresh one by mtime, so the build is part of the command rather than a step to remember. When it reports drift, `npm run openapi:export` is the fix and the resulting diff belongs in the PR.

Two failure modes this ordering exists to prevent:

- **Running tests over a tree that does not compile.** Jest transpiles per-file with SWC and does **not** typecheck, so a broken signature can pass every test and fail the build. `typecheck` is first for that reason alone.
- **Reporting a check you did not run.** "Tests pass" after editing only a `.py` file means `npm run test` said `--passWithNoTests`. Name the suite you ran, or run `test:py` too.

**Any box below that a command can decide, let the command decide.** The boxes are for the properties no command can see.

### Reuse

- [ ] Searched `packages/` before writing any helper; anything cross-service lives there.
- [ ] Any source scan added carries a corpus floor AND a pattern-fires test, and guards a property that has no runtime expression — or is paired with the test that does (§13.8).
- [ ] No duplicated enum, timestamp conversion, metadata key, or hashing helper.

### Security & tenancy

- [ ] Identity from `@CurrentUser()`, never from client input.
- [ ] Every query on a tenant table goes through `scoped(context)`, or through `unscoped(reason)` in a file the guard lists.
- [ ] Every query on a soft-deletable table filters `deletedAt: null`.
- [ ] Unique-field checks handled in the service layer, soft-delete aware.
- [ ] A new "unique among active rows" rule has its **partial index in the seeder's DDL block** ([ADR 0039](./decisions/0039-the-seeder-ddl-block-is-the-list.md)) — a service-layer check alone loses the race. Asked **"does the row come back?"** before choosing partial vs full `@unique` (§7.2).
- [ ] A new limit or entitlement composes as `min()` across every layer, and an over-ceiling override is **refused, not clamped** (§4.4).
- [ ] No `enum` block added to `schema.prisma`; every write path validates the value set (§7.3).
- [ ] Correct guards, in the right order; verification endpoints not self-locked.
- [ ] Hash choice matches the lookup pattern (§8.1); comparisons use `safeCompareHex`.
- [ ] No secret in a log, response, or error message; production paths are silent.

### Contracts

- [ ] `.proto` changed → `npm run proto:generate` → both ends updated.
- [ ] `npm run proto:lint` clean; `npm run proto:breaking` reviewed (no version escape hatch — §6.1).
- [ ] gRPC calls go through `BaseGrpcClient.call()` with an origin.
- [ ] `RpcException` carries a deliberate `status` from the §6.4 table.
- [ ] `undefined` → `null` normalized in the mapper; `requireProtoTimestamp` for non-optional fields.
- [ ] New NATS payload is a typed union arm in a `*.contract.ts`, and its subject is in a `*_PATTERNS` constant — **that constant is the registry**, and a subject absent from one does not exist.
- [ ] A table replicated per-service (`job_runs`, `limit_alert_generations`) was added to **every** schema that owns a copy, not just the one in front of you.

### Background jobs — see [ADR 0003](./decisions/0003-bullmq-over-nest-cron.md)

- [ ] The job is a plain method taking an explicit window — no `@Cron`.
- [ ] **Something calls it.** A repeat entry in `SchedulerModule`, with a stable `jobId`.
- [ ] BullMQ, not `@nestjs/schedule`.
- [ ] **Something records that it ran** — `JobRunRecorder.track()`; `last_succeeded_at` survives a failure.
- [ ] Ordering constraints encoded as **one job calling several in sequence**, never two cron entries minutes apart.
- [ ] An **end-to-end test drives the scheduler and reads the endpoint.**
- [ ] Anything derived from the job carries a freshness field (`dataThrough`).
- [ ] **Something ALERTS when it stops.** Adding a member to `SCHEDULED_JOBS` leaves `docker/prometheus/job-alerts.yml` a job short until it is regenerated — `npm run build -w @synapsedesk/contracts -w @synapsedesk/core && node scripts/generate-job-alerts.mjs`. The build comes first because the generator reads the BUILT lib, and a stale one silently emits the old job list.

### Surface

- [ ] Handler returns raw data; message via `@ResponseMessage` or `res.locals`.
- [ ] DTOs cover every accepted field (`forbidNonWhitelisted` 400s otherwise).
- [ ] Request DTOs live in `<entity>.dto.ts`, response DTOs in `<entity>-response.dto.ts`, and every response class ends `ResponseDto` (§12.1).
- [ ] A `?` dropped in favor of a default carries `@ApiPropertyOptional()`, the default satisfies the field's own validators, and the proto field it feeds is **not** `optional` (§5.2).
- [ ] List endpoint extends `SearchPaginationDto` and returns `PaginationResponseDto<T>`.
- [ ] New env var added to the Joi schema **and** `env.example`.
- [ ] New permission code added to `PERMISSION_CODES` + `PERMISSION_NAMES` + role grants + [api-endpoints-plan.md §9](./api-endpoints-plan.md).
- [ ] Route, DTO or Swagger decorator changed → `npm run openapi:export`, and the diff on `docs/reference/openapi.json` is in the PR. CI's `build` job runs `openapi:check` and fails on drift.
- [ ] Endpoint documented in [api-endpoints-plan.md](./api-endpoints-plan.md); schema change reflected in [rdm-spec.md](./rdm-spec.md) — **columns, types, nullability, defaults and the enum's full value list.** A widened enum whose doc still lists the old members is the most common drift and the least visible.
- [ ] New cross-service behavior — an ordering constraint, a dial-out direction, a consistency sweep — recorded in [reference/sys-flows.md](./reference/sys-flows.md). Anything visible inside one service does **not** go there.
- [ ] `npm run lint` clean.

### Docs & comments

- [ ] Every exported symbol has a docblock whose first line says what it is (§12.3).
- [ ] No design rationale, history, or migration note inside a docblock — it went to an ADR or the PR.
- [ ] Traps sit as `//` comments on the line they apply to.

### Testing

- [ ] Unit tests mock `PrismaService` and every collaborator; nothing touches a real database.
- [ ] A new Prisma query with tenant or soft-delete filtering has an **e2e** test against a real test database (§13.3).
- [ ] Test database reset runs in `beforeEach` and uses the right strategy for the service (§13.3, Golden Rule 12).
- [ ] New factory functions carry the uniqueness counter for every `@unique`/partial-unique field.
- [ ] New gateway endpoint has an e2e test asserting the **envelope**, not just the HTTP status.
- [ ] `describe`/`it` titles follow §13.1.
- [ ] `jest.clearAllMocks()` in `afterEach`.
- [ ] Any RPC this PR adds is executed by a test in the service that **owns** it (§13.6).

---

## 15. Related Documents

See [README.md](./README.md) for the full map: core specs, `decisions/`, `reference/`, and the numbered implementation plans.

When a rule here conflicts with the code, one of them is wrong — say which in the PR rather than silently following the other.
