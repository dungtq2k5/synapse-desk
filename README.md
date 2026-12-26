<!-- markdownlint-disable-next-line MD033 -->
# <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/mark-dark.svg"><img src="docs/assets/readme/mark-light.svg" alt="SynapseDesk logo" width="40" align="top"></picture> SynapseDesk

An enterprise AI helpdesk: a knowledge base your users can ask questions of, and a ticketing system that takes over when the answer is not in it.

Documents are uploaded, parsed, chunked and embedded; questions are answered by a retrieval pipeline that cites the chunks it used, refuses when the corpus does not support an answer, and hands off to a human agent when it should. Everything is multi-tenant, every AI call is metered against a plan, and inbound email becomes a ticket in the same thread the web UI writes to.

This repository holds the eight backend services, the web client (`apps/web`), the Android app (`apps/mobile`), and the manifests to run them.

## Contents

- [Screens](#screens)
- [What is in here](#what-is-in-here)
- [Documentation](#documentation)
- [Setup, from A to Z](#setup-from-a-to-z)
- [The web client](#the-web-client)
- [The mobile app](#the-mobile-app)
- [Running the tests](#running-the-tests)
- [Docker images](#docker-images)
- [Kubernetes](#kubernetes)
- [Inbound email](#inbound-email)
- [License](#license)

## Screens

Every screen is designed in Figma at 1440 and 390 px, in light and dark mode. Eight of them:

| Agent: the ticket list | Agent: a ticket, with the AI panel |
| :---: | :---: |
| [![The agent's ticket list](docs/assets/readme/tickets.png)](docs/assets/readme/tickets.png) | [![A ticket with the AI panel](docs/assets/readme/ticket-ai.png)](docs/assets/readme/ticket-ai.png) |
| **End user: asking the assistant** | **Knowledge: documents** |
| [![A conversation with the assistant](docs/assets/readme/ask.png)](docs/assets/readme/ask.png) | [![The knowledge documents list](docs/assets/readme/knowledge.png)](docs/assets/readme/knowledge.png) |
| **Analytics** | **Platform console** |
| [![The analytics overview](docs/assets/readme/analytics.png)](docs/assets/readme/analytics.png) | [![The platform console overview](docs/assets/readme/platform.png)](docs/assets/readme/platform.png) |
| **Voice input: dictating a question** | **Voice input, in dark mode** |
| [![Dictating a question, with the voice's wave and the time](docs/assets/readme/voice.png)](docs/assets/readme/voice.png) | [![Dictating a question in dark mode](docs/assets/readme/voice-dark.png)](docs/assets/readme/voice-dark.png) |

## What is in here

A Turborepo monorepo in three parts: `apps/` holds the clients, `services/` holds the backends, and `packages/` holds the code they share. The npm workspaces are `apps/*`, `services/*` and `packages/*`; everything else is deliberately outside them.

| Client | Port | What it is |
| :--- | :--- | :--- |
| [`apps/web`](apps/web/) | `5173` | Next.js (App Router), shadcn/ui on Tailwind CSS. It renders pages and calls the gateway's public API, nothing else — see [The web client](#the-web-client) |
| [`apps/mobile`](apps/mobile/) | — | The Android app for the end user: Expo (React Native), NativeWind. It calls the same public API and socket as the web — see [The mobile app](#the-mobile-app) |

| Service | Port | Speaks | Owns |
| :--- | :--- | :--- | :--- |
| [`api-gateway`](services/api-gateway/) | `3000` | HTTP, GraphQL, WebSocket | The only public surface. Auth, cache, rate limits, fan-out |
| [`auth-service`](services/auth-service/) | `5001` | gRPC | Users, organizations, roles, 2FA, invitations, billing |
| [`ticket-service`](services/ticket-service/) | `5002` | gRPC | Tickets, messages, assignment, SLA, analytics rollups |
| [`storage-service`](services/storage-service/) | `50253` | gRPC | Presigned upload/download against Firebase Storage |
| [`ingestion-service`](services/ingestion-service/) | `5004` | gRPC | Documents, parsing, OCR, chunking, embedding, quotas |
| [`notification-service`](services/notification-service/) | `5005` | gRPC | Email, SMS, push, in-app, webhooks |
| [`rag-service`](services/rag-service/) | `50255` | gRPC | Python. Retrieval, reranking, generation, injection defense |
| [`speech-service`](services/speech-service/) | `50256` | gRPC | Python. Voice input: a recording to text with local Whisper on the CPU, never stored |

| Also | What it is |
| :--- | :--- |
| [`packages/api-client`](packages/api-client/) | Browser-safe: the clients' REST client, **generated** from `docs/reference/openapi.json` by Orval, and the session fetcher the web and the app share |
| [`packages/client-logic`](packages/client-logic/) | Browser- and Hermes-safe pure logic the web and the app share: the thread, ticket labels, password rules, relative times, attachment checks |
| [`packages/design-tokens`](packages/design-tokens/) | The Figma design tokens as JSON, read by the web's token build and the app's theme; never hand-edited |
| [`packages/contracts`](packages/contracts/) | Browser-safe: event names and shapes, enum values, limits, permission codes, and the one module that writes every date and time a person reads |
| [`packages/core`](packages/core/) | Browser-safe pure functions: email normalization, masking, limit comparison, job staleness |
| [`packages/nest-common`](packages/nest-common/) | Server code the Node services share: NATS and JetStream, publishers, tenant scope, the SSRF guard |
| [`packages/grpc-proto`](packages/grpc-proto/) | The `.proto` files and their generated types |
| [`packages/testing`](packages/testing/) | Helpers the test suites share; never shipped |
| [`packages/repo-guards`](packages/repo-guards/) | The repo-wide guard specs |
| [`k8s/`](k8s/) | Deployments, Services, StatefulSets, Ingress, NetworkPolicy |
| [`docker/`](docker/) | The Dockerfiles and the image checks |
| [`scripts/`](scripts/) | Key generation, seeding, schema verification, generators |

Backing services, all from `docker-compose.yml`: four Postgres instances (one per schema-owning service — there are no cross-service foreign keys), Redis, NATS with JetStream, Qdrant, and the Firebase emulators (the `firebase` service: Storage on 9199, Authentication on 9099, so Google sign-in works locally with no Google account; presigned uploads work against it too: storage-service hands out the emulator's own upload URL, with `uploadMethod: POST`, since the emulator refuses signed URLs).

## Documentation

**[`docs/README.md`](docs/README.md) is the map.** Every document there has exactly one job and that page says which. The entry points worth knowing:

| If you want to | Read |
| :--- | :--- |
| Write code in this repo | [`docs/development-conventions.md`](docs/development-conventions.md) |
| Know why something is the way it is | [`docs/decisions/`](docs/decisions/) — 56 ADRs, append-only |
| Follow an end-to-end path | [`docs/reference/flows/`](docs/reference/flows/) |
| Build a client | [`docs/graphql-api.md`](docs/graphql-api.md), [`docs/websocket-api.md`](docs/websocket-api.md), [`docs/webhooks.md`](docs/webhooks.md) |
| Know what is currently broken | [`docs/reference/known-gaps.md`](docs/reference/known-gaps.md) |
| Deploy | [`k8s/README.md`](k8s/README.md) |

## Setup, from A to Z

### Prerequisites

| Tool | Version | Why |
| :--- | :--- | :--- |
| Node | **24.22.1** — see `.nvmrc` | `nvm use` picks it up |
| npm | **11.19.1** — pinned by `packageManager` | Workspaces |
| Docker + Compose | any current | The eight backing services |
| Python | **3.12** | `rag-service` and `speech-service`; matches the image base |

Optional, and only for **scanned** PDFs: `poppler-utils` and `tesseract-ocr` on your PATH. `OcrService` probes for both at boot and degrades with a warning rather than failing, so skip them until you need OCR.

### 1. Install

```sh
npm ci
```

### 2. The root `.env` — read by Compose, and by nothing else

```sh
cp .env.example .env
```

Every `${VAR}` in `docker-compose.yml` resolves from this file. It is gitignored, and a missing value is not a missing feature: Compose substitutes an empty string, the Postgres containers come up with no user, no password and no database, and the failure surfaces much later as services that cannot connect.

The defaults are container credentials for a stack listening on localhost. Leave them alone unless you have a port conflict — the per-service `DATABASE_URL`s in step 5 have to agree with whatever you put here.

### 3. Start the backing services

```sh
docker compose up -d --wait
```

`--wait` waits only for services that declare a healthcheck. All nine in the default set do (`nats-test` is the e2e suites' own broker, on 24222, cleared at every run; the services themselves use `nats`) — Prometheus sits behind the `observability` profile and is not started by this command.

#### Optional: Prometheus, to read the alert rules

`docker/prometheus/job-alerts.yml` is generated from `SCHEDULED_JOBS` and holds a staleness and a missing-series rule per job. Nothing reads it unless you start this, which sits behind a profile so `docker compose up -d --wait` above — and CI — are unaffected.

```sh
docker compose up -d prometheus                     # naming it activates its profile
docker compose --profile observability down         # the teardown; see below
```

Then `http://localhost:9090` — `/targets`, `/rules` (22 today, 11 jobs x 2) and `/alerts`.

**Set `METRICS_HOST = 0.0.0.0` in `services/api-gateway/.env` first.** It defaults to `127.0.0.1` and should, but a container scraping the host then reaches a socket that is not listening for it: the target reads `DOWN` on `/targets` and nothing on that page points at a bind address. It is the one failure worth knowing in advance.

**Teardown needs the flag even though startup does not.** `docker compose down` does **not** stop a profiled service — it removes the other eight, leaves this one running holding `synapsedesk-network`, prints `Resource is still in use`, and exits `0`. Only `--profile observability down` reaches it.

On a fresh database every `ScheduledJobMissing` fires after thirty minutes, which is correct: no job has run. Note that it also fires when the target is `DOWN`, so it is not by itself evidence that anything was scraped — `/targets` is.

#### Optional: local models (Ollama)

rag-service and ingestion-service call **Gemini** by default. They can call local models through **Ollama** instead, chosen per role: `AI_GENERATION_PROVIDER` (rag-service) and `AI_EMBEDDING_PROVIDER` (rag-service **and** ingestion-service, always the same value), each `gemini` or `ollama`.

```sh
docker compose up -d ollama                         # naming it activates the local-ai profile
docker compose --profile local-ai exec ollama ollama pull qwen2.5:3b-instruct-q4_K_M
docker compose --profile local-ai exec ollama ollama pull qwen2.5:7b-instruct-q4_K_M
docker compose --profile local-ai exec ollama ollama pull nomic-embed-text:v1.5
npm run ai:check-local                              # do the configured models fit this machine?
```

- **The root `.env`'s `OLLAMA_*` lines** set the port, the model store (by default your own `~/.ollama/models`, so nothing downloads twice), your user and group ids, and the host's `video` and `render` group ids, which open the GPU. The image runs on a Radeon through Vulkan. **Stop a host Ollama service first** (`sudo systemctl disable --now ollama`): two servers would split the GPU.
- **Switching generation** is the env line and a restart of rag-service.
- **Switching embedding is a rebuild,** because vectors from different models can't be compared. Each model has its own Qdrant collection, built from the chunk text in Postgres by `npm run ai:reembed -- --model <gemini|ollama>`. The four steps, with the services stopped for the catch-up, are in the `.env.example` of both services and in `services/ingestion-service/src/ai-reembed.ts`. Until a model's collection is complete, retrieval answers 503.
- **What fits:** the 3B answers at about 87 tokens a second on an 8 GB Radeon, and about 17 on the CPU. The 7B fits the GPU but not beside the 3B, so `OLLAMA_MAX_LOADED_MODELS = 2` loads it on demand.
- **Teardown:** `docker compose --profile local-ai down`, for the same reason as Prometheus's.

### 4. Generate credentials

```sh
npm run keys:generate          # RS256 keypairs: access + 2FA
npm run keys:service-account   # throwaway Firebase service-account keys
npm run keys:test-tls          # the self-signed pair the e2e receivers listen with
```

`keys:generate` writes four files and **refuses to overwrite an existing one** — rotating the pair invalidates every access token already issued, so it is opt-in via `npm run keys:generate -- --force`.

| File | Who holds it |
| :--- | :--- |
| `services/auth-service/secrets/jwt-access.key` | auth-service — the only service that may **mint** a token |
| `services/auth-service/secrets/jwt-2fa.key` | auth-service |
| `services/api-gateway/secrets/jwt-access.pub` | api-gateway — can only **verify** |
| `services/api-gateway/secrets/jwt-2fa.pub` | api-gateway |

`keys:service-account` writes `services/storage-service/serviceAccountKey.json` and `services/auth-service/serviceAccountKey.json`. These are synthetic RSA credentials, not Google ones: `firebase-admin` refuses to initialize without a well-formed key, `cert()` makes no network call, and the Storage emulator never checks a signature. Its `project_id` is `synapsedesk-test`, the emulators' project, which is what lets auth-service accept the Auth emulator's Google ID tokens: **put a real Firebase project's key in `services/auth-service/` and Google sign-in fails locally** ("incorrect aud claim"). It is idempotent — it exits 0 when the file exists.

`keys:test-tls` writes `receiver-key.pem` and `receiver-cert.pem` into `services/notification-service/test/fixtures/` and `services/storage-service/test/fixtures/`. Two e2e suites start a real `https` server on an ephemeral port — the outbound-webhook sender and the remote-source fetcher — and `createServer` needs the pair on disk. Nothing verifies the certificate (the sender's dev hatch relaxes that for a localhost receiver, which is self-signed by nature), so it is generated rather than committed. Skip it and `npm run test:e2e` fails with `ENOENT … receiver-key.pem` before its first assertion. Idempotent: it exits 0 unless the pair is missing or expired, and `-- --force` replaces it.

Real Google credentials are needed only for real Google sign-in and a real Storage bucket, neither of which local development requires.

### 5. Per-service `.env` files

Each service loads `.env` from its **own** directory, validated by a Joi schema at boot. Every key in each `.env.example` is required.

```sh
for s in api-gateway auth-service ticket-service ingestion-service \
         notification-service storage-service rag-service speech-service; do
  cp "services/$s/.env.example" "services/$s/.env"
done
cp apps/web/.env.example apps/web/.env
```

**A plain copy does not boot.** These values are placeholders, and two of them fail in ways worth knowing in advance:

| Where | Key | Change it to | What happens otherwise |
| :--- | :--- | :--- | :--- |
| all four DB services | `DATABASE_URL` | user `postgres`, password `password123456789` — whatever your root `.env` says | Cannot connect. The example ships `user:password` |
| `auth-service` | `SUPER_ADMIN_PASSWORD` | anything of your own: 12+ characters, with a lowercase letter, an uppercase letter, a digit and a symbol. **First boot only:** delete it once the Super Admin exists | **Boot is refused.** Both published placeholder values are on a blocklist outside `NODE_ENV=test`, so a deployment that edited every line but this one cannot get a super-admin whose password is in the repository |

`INBOUND_EMAIL_SECRET` needs one more thing that no single file can state: the **same value** must reach `api-gateway` and `notification-service`. Both examples ship a byte-identical placeholder, and `env-contract.spec.ts` keeps them that way — because a mismatch between the gateway and notification is **silent**: `parseTicketReplyToken` returns `null` and every email reply opens a new ticket instead of threading, with nothing in a log.

Also worth setting now, though nothing refuses to boot without them:

- `TWO_FACTOR_MASTER_KEY` (auth-service) — 32 chars minimum.
- `GEMINI_API_KEY` (ingestion-service **and** rag-service) — no embeddings and no generated answers without it, unless both roles run on Ollama (see [Optional: local models](#optional-local-models-ollama)).
- `RESEND_API_KEY` (notification-service) — a sending-only Resend key, with `EMAIL_SENDER` on a domain verified in Resend. Without a verified domain, `onboarding@resend.dev` sends only to the Resend account's own address.
- `RESEND_GATEWAY_API_KEY` and `RESEND_WEBHOOK_SECRET` (api-gateway) — inbound mail; see [Inbound email](#inbound-email).
- Stripe keys (auth-service) are **optional**. Without them the billing endpoints return `UNAVAILABLE` and everything else, login included, is unaffected.

### 6. The Python environment

```sh
npm run setup:py
```

Creates a venv for each Python service, `services/rag-service/.venv` and `services/speech-service/.venv`. For each it installs `requirements.lock` with every hash checked, then the development tools from `requirements-dev.txt`. It fetches speech-service's Whisper models (`tiny` and `small`; `SPEECH_SETUP_MODELS=tiny` fetches only the test model) into `services/speech-service/.models/`, and the reranker's model into `services/rag-service/.models/`, pinned by revision and checksum (the image ships the same model). rag-service refuses to start without it, or with a model from an older pin, and names this command; run it again whenever it says so. `turbo run dev` launches rag-service from that venv, so it has to exist before step 8 — and `npm run format`, `format:check` and `check` run Ruff from it, so they need it too. After changing `requirements.txt`, `npm run lock:py` regenerates the lock; it needs [`uv`](https://docs.astral.sh/uv/).

### 7. Build, then create the databases

```sh
npm run build      # packages first: the schema step runs each service's built dist/
npm run db:reset   # creates every dev and test database (and its shadow), then db:apply
```

**`db:apply` is production's schema step,** in every environment ([ADR 0049](docs/decisions/0049-every-database-gets-the-production-schema-path.md)): it checks the database exists and was built by migrations, runs `prisma migrate deploy`, then `schema-apply` (the partial indexes, `CHECK`s and extensions Prisma can't express). After pulling new migrations, `npm run db:apply` (and `db:apply:test`) brings each database up to date; one service: `npm run db:apply -w @synapsedesk/<service>`.

**A database built by `prisma db push`** has no migration history, so `db:apply` refuses it and names the fix: run `npm run db:reset` once. **Changing the schema:** edit `schema.prisma`, then `npm run db:migrate -w @synapsedesk/<service> -- <snake_case_name>` writes the migration from the shadow database alone (the dev database is never read); CI fails when the schema and its migrations disagree. `npx prisma db push` is for trying something by hand only; no script or setup uses it.

Then, once per ingestion database:

```sh
npm run projection:backfill -w @synapsedesk/ingestion-service
```

The nightly chunk-usage projection adds to counters from a cursor and refuses to run without one, because seeding it means resetting every chunk row — a lock the 02:00 job must not take on a live table. On an empty database this takes a second and seeds the cursor; skip it and that one nightly step fails until you run it.

### 8. Run

```sh
npm run dev
```

`turbo run dev` starts all eight services and the web client. It already depends on `^build` and `db:generate`, so a Prisma client or a stale lib is not something you have to remember — but `nest start --watch` only watches a service's own `src/`, so an edit inside `packages/` during a session needs a rebuild to propagate.

On first boot auth-service seeds itself (`SEED_ON_BOOTSTRAP = true`): permissions, the system user, and the super admin from `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_PASSWORD`. That account is how you log in. `SUPER_ADMIN_PASSWORD` is read only on the boot that creates it, so remove it from auth-service's environment afterwards; changing `SUPER_ADMIN_EMAIL`, or deleting that account, makes the next boot create one again and need the password again. **A Super Admin must use two-step.** In development and tests, `SUPER_ADMIN_TOTP_SECRET` (a base32 secret, refused under production) enrolls it at boot, new or existing, and replaces a stored secret that differs from it or that `TWO_FACTOR_MASTER_KEY` can't decrypt (with a warning in the log), so signing in by hand needs an authenticator holding that secret, and scripts compute the code with `otplib`. A code is accepted once per 30-second step. Without the setting, the Super Admin enrolls at their first sign-in.

| Reach | At |
| :--- | :--- |
| The web client | `http://localhost:5173`. It proxies `/api`, `/graphql` and `/socket.io` to the gateway, so the browser sees one origin |
| REST | `http://localhost:3000/api/v1` — prefix `api` + URI version `v1`; `GLOBAL_PREFIX` is the word, not the path |
| GraphQL | `http://localhost:3000/graphql` — **not** under the prefix |
| Swagger | `http://localhost:3000/api/v1/docs`, with `SWAGGER_ENABLED = true`; the same document as a tracked file at [`docs/reference/openapi.json`](docs/reference/openapi.json), regenerated by `npm run openapi:export` |
| Liveness / readiness / version | `/health`, `/health/ready`, `/version` — outside the prefix, because an orchestrator cannot negotiate an API version |
| Prometheus metrics | `http://127.0.0.1:9464/metrics` |

### 9. Optional: billing catalog and demo data

Both are dry-run by default and print exactly what they would write.

```sh
npm run stripe:provision          # Products, Prices and a portal config, in your Stripe sandbox
npm run stripe:provision:apply
npm run plans:seed                # subscription_plans, reading the ids back from Stripe
npm run plans:seed:apply
npm run seed:demo                 # a populated tenant; needs the stack running
npm run seed:demo:apply
```

`stripe:provision` reads `STRIPE_RESTRICT_KEY` and `STRIPE_WEBHOOK_URL` from the **root** `.env`. A restricted key (`rk_test_…`) scoped to Products, Prices, Billing Portal and Webhook Endpoints (read **and** write — the dry run lists before it decides) is all it needs; a full `sk_` reaches much further than the job.

Two things only `--apply` does, and the portal depends on the first: it creates the **marked** portal configuration (`metadata.synapsedesk_portal`) that `createPortalSession` insists on — until it exists, opening the billing portal is refused with a message naming this script — and it creates the Stripe webhook endpoint, printing its signing secret **exactly once**; put that in `services/auth-service/.env` as `STRIPE_WEBHOOK_SECRET`.

## The web client

`apps/web` is a **renderer, not a backend** ([ADR 0047](docs/decisions/0047-the-web-server-is-a-renderer.md)). Its server renders pages by forwarding the browser's own cookies to the gateway's public API, with `cache: 'no-store'` on every call. It never refreshes a token, never calls a service directly, and never decides who may see what. When the gateway answers 401 during server rendering, the page renders without its data, and the browser fetches, refreshes once and retries.

- **REST by default.** The client is generated: `npm run generate` writes `packages/api-client/src/generated/` from the committed `docs/reference/openapi.json`, so a breaking change to the document fails the web's typecheck. GraphQL is used only where REST can't serve a screen, and no screen needs it yet.
- **Design tokens** come from Figma as W3C design-token JSON, committed in `packages/design-tokens/` (`@synapsedesk/design-tokens`), shared by the web and the mobile app. Style Dictionary turns them into CSS variables (`npm run tokens -w @synapsedesk/web`, run by `dev`, `build` and `typecheck`). Components use semantic tokens only. A guard fails on a color literal or a Tailwind palette class.
- **Components** are shadcn/ui, copied into `apps/web/src/components/ui/` and ours to change.
- **Realtime:** one Socket.IO client per tab, on the gateway's `/ws` namespace, through `/socket.io`.
- **Security headers:** `src/proxy.ts` sets a per-request nonce and the Content-Security-Policy. It does nothing else, and in particular nothing about who is signed in.

In the cluster the Ingress sends `/api`, `/graphql` and `/socket.io` to the gateway and everything else to `web` (`k8s/ingress.yaml`); `docker/web.Dockerfile` builds the image from Next's standalone output.

## The mobile app

`apps/mobile` is the end user's product on Android: ask the assistant, follow requests and their threads, attach files, read the knowledge base, get push notifications, and manage the account (profile, password, two-step, sessions). Agents and administrators use the web. There is no iOS build and no store release yet.

[**`apps/mobile/README.md`**](apps/mobile/README.md) owns how to build and run it. In short:

- **An Expo development build** (React Native on Hermes, Expo Router), styled with NativeWind from the same design tokens as the web.
- **The same API as the web, and nothing private:** the generated `@synapsedesk/api-client` over REST, one Socket.IO client for live updates, and the session kept in the cookie jar, refreshed by the session fetcher the web uses. The logic both clients need lives in `@synapsedesk/client-logic`, so a rule changes once.
- **Sign-in** by email and password, Google, and two-step; **push** through Firebase Cloud Messaging, sent by notification-service.
- **It reads two origins and one file:** `GATEWAY_URL`, `WEB_URL`, and a `google-services.json` each developer downloads, which is private and gitignored.
- **It is not started by `npm run dev`.** Metro and the build are their own commands, in its README.

## Running the tests

```sh
npm test                 # unit, every workspace, in five parts: the web, the mobile app, the gateway, the other services, then the rest
npm run test:py          # pytest, rag-service
npm run test:py:speech   # pytest, speech-service
npm run test:e2e:mobile  # the app's Maestro flows, on the one device adb sees
npm run check            # lint, lint:py, format:check, typecheck, typecheck:py
npm run mutation:core    # mutation testing of one target; every target has its own mutation:<target> script
```

Tests print their results, not the services' logs. When a failure needs the logs, `TEST_LOGS=1 npm test` brings them back.

Mutation testing changes the source one small edit at a time and reports every edit no test noticed. It isn't part of `npm test` or `check`, and it is heavy (a worker can reach about 5 GB), so run one target at a time, alone.

- **TypeScript:** `mutation:<target>` runs StrykerJS against that target's own unit suite, with the report in `reports/mutation/<target>/index.html`. The targets are the shared packages with logic (`contracts`, `client-logic`, `core`, `nest-common`, `grpc-proto`), every Node service, the web's pure modules and the app's (both against their own specs only), and the larger services split into parts (`mutation:api-gateway-graphql`, `mutation:ingestion-service-parser`, and so on). `stryker.config.mjs` holds each target's floor, and every file it leaves out names the suite that tests it instead.
- **rag-service:** `mutation:rag-service-<part>` runs mutmut against its pytest suite, offline, in five parts (`server`, `generation`, `providers`, `retrieval`, `config`).
- **speech-service:** `mutation:speech-service` runs mutmut against its pytest suite on Whisper `tiny`, in one part. It takes a few minutes.
- **The weekly run:** the `mutation.yml` workflow (Mondays, or by hand) runs every target in full and fails one whose score falls under its floor.

`test:e2e:mobile` starts nothing: the dev stack, Metro and the installed app come first, and it isn't part of CI (it needs an emulator). [`apps/mobile/README.md`](apps/mobile/README.md) says how to run it.

CI's `sonar` job sends each analysis to SonarCloud, with one coverage report merged from the unit, service e2e, web e2e and Python jobs. It waits for the quality gate, and fails when new code is under 90% covered. It runs on pushes to `main` only, SonarCloud's main branch: the organization's plan analyzes no other branch, so a pull request gets its result after it merges. `sonar-project.properties` says what is analyzed and what counts toward coverage.

End-to-end suites need the stack up and their own databases, made by the same schema step:

```sh
npm run db:reset -- --test-only   # once, or after a migration you can't apply in place
npm run test:e2e         # six suites, sequential
```

Each suite runs on its own NATS broker (`nats-test`, which every `.env.test` names) and clears it first (`npm run nats:reset:test`), so it never reads, consumes or deletes anything on the dev stack's broker.

With `E2E_COVERAGE_DIR` set, each Node e2e suite also writes `<dir>/<service>/lcov.info`, with paths relative to the repository.

`npm run test:system` is **destructive** and says so: it flushes the entire dev Redis, drops the Qdrant collections (each alias and the collection behind it) and resets the JetStream streams, in setup _and_ teardown. Postgres is the only store it spares. **Don't run another suite against the dev stack while it runs:** rag-service's pytest uses the same Qdrant (`QDRANT_URL` in its `.env.test`) and errors when the collection is dropped under it.

`npm run test:e2e:web` drives the web client in Chromium across the whole system (`test/e2e-web/`, Playwright): sign-in through every leg, the expired-session fallback, a live reply between two browsers, and sign-out. That's the `chromium` project. The `screens` project drives **every state of every screen** and checks each one three ways:

- what it says;
- **axe** accessibility, in light and dark;
- a **screenshot baseline** at 1440 and 390 px, in light and dark, kept in `test/e2e-web/__screenshots__/`.

The baselines are drawn by the browser inside the pinned Playwright image, so fonts render the same on every machine. They protect an approved look from accidental change; they aren't compared with Figma. When a change is meant to move a screen, `npm run test:e2e:web:update-screens` redraws the baselines that changed, and the new PNGs are reviewed in the diff like code. Before a screen's first baseline is approved, compare it with its Figma frame.

The suite reuses `test:system`'s setup, so it is destructive in the same way. CI runs it in the `e2e-web` job. **Billing runs against a fake Stripe**, which `test:system`'s setup starts in-process: auth-service reaches it through `STRIPE_API_BASE_URL` (refused under `NODE_ENV=production`), the plans seed reads its catalog, its Checkout and portal pages redirect straight back, and it sends the signed webhooks that move entitlements. So the suite needs no Stripe key at all. A dev database seeded from the real sandbox holds price ids the fake doesn't know: run `node scripts/reset-databases.mjs --dev-only` once. Install the browser once with `npx playwright install chromium`.

**Two web budgets run in CI.** `npm run check:web-build` fails when a route's first-load JavaScript grows past its budget in `apps/web/bundle-budgets.json` (read from Next's `.next/diagnostics/route-bundle-stats.json`, uncompressed), or when the client bundle carries a credential's name or shape. The `web-vitals` job runs the `vitals` Playwright project on an uninstrumented build and fails a main screen over **LCP 1 s, CLS 0.1 or INP 200 ms**, the median of three loads, with its numbers in the job summary.

The suite starts rag-service in its model-free mode (`RAG_OFFLINE_MODEL=true`, refused under `APP_ENV=production`), on every machine and in CI, so it needs no `GEMINI_API_KEY` and the AI journeys assert fixed text: embeddings are a fixed function of the words, and an answer reads "This answer comes from the offline model, citing [1]." for each source it found. ingestion-service has the same mode (`INGESTION_OFFLINE_MODEL=true`, refused under `NODE_ENV=production`), whose vectors are rag-service's, so an uploaded document is found by an offline question. The real model stays covered by rag-service's live tests in the Python job. **The Google sign-in rows need the internet:** Firebase's popup sign-in loads `apis.google.com/js/api.js` before it opens, even against the Auth emulator.

**A test run never reaches Resend, Stripe or Firebase for real, whatever your `.env` holds.** Every stack starts through `startStack` (`test/system/utils/stack.ts`), whose providers step points the services at a fake Resend and a fake Stripe (`test/system/utils/fake-resend.ts`, `fake-stripe.ts`) and at the Firebase Auth and Storage emulators, blanks Twilio and the push key, which have no fake, then refuses to start if any provider would still reach the real service. The fake Resend records every mail (`GET /__sent`) and prints a count when the stack stops. **Gemini is the exception, on purpose:** `test:system`'s AI steps and rag-service's `test_multimodal_e2e.py` call the real models with the `GEMINI_API_KEY` in `.env`, and are billed for it; `test:e2e:web` uses the offline models, since its screens need the same answer every run.

The specs under `packages/repo-guards/src/` are contract guards rather than unit tests — they check the manifests against the application, the images against the Dockerfiles, the env schemas against the `.env.example` files, and the flow documents against the symbols they cite. A `.env.example` that gains a key without a schema entry fails there.

## Docker images

Four Dockerfiles, thirteen images. The Node services build from one file with a `SERVICE` build arg; ingestion adds OCR, and the four schema-owning services also build a `migrate` target for their init container. The web client builds from `docker/web.Dockerfile`, from Next.js's standalone output, and `docker/check-images.sh` builds and boots it with the others.

```sh
docker build -f docker/node-service.Dockerfile \
  --target runtime \
  --build-arg SERVICE=api-gateway \
  --build-arg GIT_SHA="$(git rev-parse HEAD)" \
  --build-arg BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -t api-gateway .
```

| Target | Used by |
| :--- | :--- |
| `runtime` | api-gateway, auth, ticket, notification, storage |
| `runtime-ocr` | ingestion-service — adds poppler and one Tesseract language pack per `OCR_LANGUAGES` entry |
| `migrate` | auth, ticket, ingestion, notification. `FROM build`, not `FROM runtime` — the Prisma CLI is a devDependency and `prisma.config.ts` loads through TypeScript. 3.17 GB against runtime's 1.01 GB, and it runs for seconds in a pod's init phase |

rag-service and speech-service build from their own Dockerfiles (`docker/rag-service.Dockerfile`, `docker/speech-service.Dockerfile`); their stages genuinely differ. `./docker/check-images.sh` builds everything and asserts the runtime trees resolve; CI runs it on every push (`npm run images:check`), and locally it is minutes, not seconds, so run it when the Dockerfiles change.

To run a locally built image against the Compose stack, generate the per-service container env first — it rewrites host addresses to Compose service names:

```sh
node scripts/generate-docker-env.mjs
docker run --network synapsedesk-network --env-file services/api-gateway/.env.docker api-gateway
```

## Kubernetes

[**`k8s/README.md`**](k8s/README.md) owns this. Nine Deployments (the eight services and the web client), nine Services, one Ingress, two StatefulSets and three NetworkPolicies; the decisions are [ADR 0043](docs/decisions/0043-the-cluster-shape.md).

Four things it does **not** create and will not tell you about twice: a namespace, a CNI that actually enforces NetworkPolicy, a default `StorageClass`, and an `ingress-nginx` controller. Read _Before the first apply_ before the first apply — an existing database built by `db push` has no `_prisma_migrations` row and needs `prisma migrate resolve --applied 0_init`, or `migrate deploy` will try to create tables that are already there.

`ConfigMaps` and `Secret` skeletons under `k8s/generated/` are generated from each service's `.env.example` and must not be hand-edited:

```sh
node scripts/generate-k8s-config.mjs --check
```

## Inbound email

Mail arrives through [Resend](https://resend.com): Resend receives it on `INBOUND_EMAIL_DOMAIN` and posts an `email.received` webhook to the gateway, which fetches the body with its own key. [`docs/reference/flows/inbound-email.md`](docs/reference/flows/inbound-email.md) owns the flow; [ADR 0046](docs/decisions/0046-resend-for-both-directions.md) the decision.

```sh
# root .env: RESEND_PROVISION_KEY (full access) and RESEND_WEBHOOK_URL
npm run resend:provision                    # dry run — what it would create
npm run resend:provision:apply              # create the webhook; prints its signing secret
npm run resend:provision -- --print-secret  # read the secret back later
```

Put the printed secret in the gateway's `.env` as `RESEND_WEBHOOK_SECRET`, beside `RESEND_GATEWAY_API_KEY` — a different key from notification-service's sending key. The tenant lives in the local part (`support+{token}@…`), so every tenant shares one receiving domain; a `.resend.app` address needs no DNS in development.

**Do the MX record last.** Everything before it is testable from a recorded payload; pointing a live MX record at an unfinished endpoint means debugging business logic through a mail transport, where every iteration is an email you send yourself and wait for.

## License

Copyright (C) 2026 [dungtq2k5](https://github.com/dungtq2k5).

SynapseDesk is free software: you can redistribute it and/or modify it under the terms of the **GNU Affero General Public License, version 3** as published by the Free Software Foundation. The full text is in [LICENSE](LICENSE).

It is distributed in the hope that it will be useful, but **without any warranty** — without even the implied warranty of merchantability or fitness for a particular purpose. See the license for details.

**Section 13 is the clause that matters for a backend like this one.** Running a modified version to serve users over a network counts as conveying it: whoever does that must offer those users the corresponding source of their modified version. Running it unmodified, or using it internally, triggers nothing.
