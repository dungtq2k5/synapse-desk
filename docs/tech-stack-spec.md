# **Comprehensive Tech Stack Specification**

## **1. Architectural Model Overview**

The system is designed as a **Polyglot Hybrid Microservices Architecture**:

- **TypeScript (Node.js)** drives core business logic, API gateways, authentication, real-time client communication, and helpdesk operations.
- **Python** powers the RAG (Retrieval-Augmented Generation) microservice: embedding, hybrid retrieval, reranking and every LLM call, against **Gemini** by default or **local models through Ollama**, chosen per role in the environment (§4). **It does not parse documents** — extraction and chunking are TypeScript, in `ingestion-service` (§4a), and `rag-service` is read-only against `postgres_ingestion`.
- **Python** also runs voice input: `speech-service` turns a recording into text with Whisper on the CPU (§4b).
- **Synchronous IPC:** gRPC (via Protocol Buffers) for sub-millisecond cross-language function calls.
- **Asynchronous IPC:** NATS. Domain events go over core NATS (at most once) and are reconciled from state where it exists ([ADR 0041](./decisions/0041-durable-subjects-are-the-ones-with-nothing-to-reconcile-against.md)); JetStream carries only what has no state to reconcile from: audit records and notifications.
- **Background Processing:** BullMQ (Redis) for heavy job execution (file uploads, parsing queues).

## **2. Frontend Layer** (`apps/web`)

| Technology | Role / Purpose | Why Selected |
| :--- | :--- | :--- |
| **Next.js 16** (App Router) | The web client and its server | The server only renders: it forwards the browser's cookies, never refreshes or sets a token, and fetches every user request with `no-store`. |
| **React 19** | User interface | Server components where nothing reacts to input, client components where something does. |
| **Tailwind CSS 4** + **shadcn/ui** (Radix) | Styling and components | Components live in `apps/web`, not a shared package. Colors, type and spacing come from the Figma design tokens through **Style Dictionary**, as CSS variables, light and dark. |
| **TanStack Query** | Server state | Every REST call goes through the generated `@synapsedesk/api-client`; GraphQL only where a screen needs it. |
| **Lucide** | Icons | One consistent SVG set. |
| **Hand-drawn SVG charts** | Analytics | No chart library: the charts are small and drawn to the design. |
| **Playwright** | End-to-end and visual tests | Every screen at 1440 and 390 px in both modes, compared with its baseline, plus axe accessibility checks and a Web Vitals budget (LCP under 1 s). |

### **2a. Mobile app** (`apps/mobile`)

The end user's product on Android. It shares the web's API client, its session rules and its client logic, and nothing in it is a second implementation of a server rule.

| Technology | Role / Purpose | Why Selected |
| :--- | :--- | :--- |
| **Expo SDK 58** (React Native 0.88, React 19, Hermes, the new architecture) | The Android app, as a development build | Native modules (push, Google sign-in, pickers) need a real build rather than Expo Go; there is no iOS build yet. |
| **Expo Router** | Navigation | File-based routes, as the web's App Router has; a bottom bar with five tabs. |
| **NativeWind 4** (Tailwind CSS 3) + React Native Reusables primitives | Styling and components | The same semantic design tokens as the web, built into a theme from `@synapsedesk/design-tokens`; light, dark, or the phone's setting. |
| **TanStack Query** + `@synapsedesk/api-client` | Server state | The generated REST client the web uses, through one session fetcher: the cookie jar holds the session, and a 401 refreshes once and retries. |
| **`@synapsedesk/client-logic`** | Shared client rules | The thread's order, ticket labels, password rules, relative times and attachment checks are written once for both clients. |
| **Socket.IO client** | Live updates | The same `/ws` namespace and frames as the web, typed from `realtime.contract.ts`. |
| **Firebase Cloud Messaging**, through `expo-notifications` | Push | notification-service sends; a rejected token is pruned on the next send. |
| **Google sign-in** (`@react-native-google-signin`) | Sign-in | The ID token goes to auth-service, as on the web. |
| **Maestro** | End-to-end flows | Drives the installed app on an emulator against the dev stack; run by hand, not in CI. |

## **3. Backend Core Tier (TypeScript / Node.js)**

| Layer / Subsystem | Primary Technology | Core Libraries / Tooling | Justification |
| :--- | :--- | :--- | :--- |
| **Framework** | **NestJS 12** | @nestjs/core, @nestjs/microservices | Enterprise-grade modular structure, native support for gRPC, NATS, GraphQL, and WebSockets. |
| **Compiler** | **SWC (@swc/core)** | the Nest CLI's `swc` builder | Sub-second builds compared to tsc. Tests run through `ts-jest` with `isolatedModules`, so a type error passes Jest: `npm run typecheck` is the type gate. |
| **API Protocols** | **GraphQL & REST** | @nestjs/graphql, @apollo/server, @nestjs/swagger | GraphQL for flexible UI data fetching; REST/Swagger for file uploads and external webhooks. |
| **Real-time Engine** | **Socket.IO** | @socket.io/redis-adapter | Token-by-token LLM output streaming and multi-instance WebSocket state synchronization via Redis. |
| **ORM** | **Prisma ORM** | @prisma/client | Auto-generated, end-to-end type safety with declarative PostgreSQL schema management. |

## **4. AI & RAG Microservice Tier (Python 3.12)**

| Layer / Subsystem | Primary Technology | Alternatives Evaluated | Justification |
| :--- | :--- | :--- | :--- |
| **IPC Server** | **`grpcio` (`grpc.aio`)** | FastAPI, Flask | **gRPC only — there is no HTTP listener and no FastAPI.** Nothing outside the cluster calls this service, so an HTTP surface would be a second entry point to secure for no caller. `grpcio-health-checking` serves `grpc.health.v1` on the same port, which is what makes the pod probeable without one. |
| **RAG Orchestration** | **None — hand-written** | LlamaIndex, LangChain | The pipeline is ~200 lines of explicit stages (retrieve → hydrate → rerank → assemble → generate). A framework earns its place by removing decisions; here every stage is a decision this system has already made differently from the default — hydrate-before-rerank ([ADR 0008](./decisions/0008-hydrate-before-rerank.md)), a per-request nonce boundary, cap checks before any work. `@langchain/textsplitters` is used **in ingestion-service** for chunking, and is the only piece of that ecosystem present. |
| **Postgres access** | **`asyncpg`, no ORM** | SQLAlchemy, Prisma | `rag-service` is **read-only** against `postgres_ingestion` and never writes a chunk row. The lexical arm is one hand-written query whose predicate is a tenant-isolation boundary — an ORM would hide the clause that must not be got wrong. |
| **Model providers** | **Gemini** (`google-genai`) by default; **Ollama** for local models | OpenAI, a hosted open model | Two switches, one per role: `AI_GENERATION_PROVIDER` and `AI_EMBEDDING_PROVIDER` (`gemini` or `ollama`). Generation switches with a restart. Ollama runs in Docker (the root Compose file's `local-ai` profile) on the host's GPU through Vulkan; `npm run ai:check-local` says whether the configured models fit the machine. Model names live only in the contracts package's AI configs and rag-service's `settings.py` / `pricing.py`, held equal by `ai-settings.contract.json`. |
| **Generation models** | Gemini: `gemini-3.5-flash-lite` (FAST, and the cheap preprocessing model), `gemini-4-argon` (QUALITY). Ollama: `qwen2.5:3b-instruct-q4_K_M` (FAST, cheap), `qwen2.5:7b-instruct-q4_K_M` (QUALITY) | — | The plan's AI tier picks the model; tenants never name one. Every call has a deadline (a total one for embeddings, an idle one between streamed frames for generation). A local model's price is the electricity it uses, measured, so a plan's AI allowance keeps metering money on both providers. The Qwen models read text only: an image or PDF attachment is named in the prompt as unread. |
| **Embedding Model** | Gemini `gemini-embedding-2` or Ollama `nomic-embed-text:v1.5`, both **768-dim** | HuggingFace bge-large-en-v1.5 | **Never tenant-configurable:** one model for the whole deployment. Vectors from different models can't be compared, so each model has its own Qdrant collection behind an alias (§6). Changing model is `npm run ai:reembed`, a rebuild from the chunk text in Postgres, with the services stopped for its catch-up (the procedure is in `ai-reembed.ts`'s docblock). |
| **Reranking Engine** | **FlashRank** (local cross-encoder, CPU) | Cohere Rerank, BGE-Reranker | Local and CPU-bound on purpose: an API reranker would be spend on the hot path. |

### **4b. Voice input (Python 3.12, in `speech-service`)**

| Layer / Subsystem | Primary Technology | Alternatives Evaluated | Justification |
| :--- | :--- | :--- | :--- |
| **Speech to text** | **`faster-whisper`** (CTranslate2), model `small`, int8, on the CPU | Gemini audio input, GCP Speech-to-Text, the browser's Web Speech API, `large-v3-turbo` | Local only, with no provider to switch. `small` matched `large-v3-turbo`'s word error rate on English and Vietnamese at less than half the time and RAM (a 60 s clip in 6.7 s, 845 MB peak), and runs beside Ollama, which sits on the GPU. [ADR 0055](./decisions/0055-voice-input-runs-on-a-local-whisper-service-of-its-own-and-is-recorded-not-charged.md). |
| **Audio decoding** | **PyAV**'s bundled libav, pinned below 19 | ffmpeg on the image | Reads the browser's webm/opus and the app's m4a/AAC with no ffmpeg installed. `faster-whisper` 1.2.1 can't decode with PyAV 19. |
| **IPC Server** | **`grpcio` (`grpc.aio`)**, the same as rag-service | — | One call, `Transcribe`, one transcription at a time with four queued. A service of its own, so its CPU and memory are capped apart from rag-service's streamed answers. |

### **4a. Document & attachment parsing (TypeScript, in `ingestion-service`)**

Parsing is **not** in the Python service, and the split is deliberate: extraction is a per-upload batch job with a retry budget and a job row, while `rag-service` is on the synchronous request path. Putting an untrusted-file parser in the request path would give a malformed upload a way to spend a caller's latency.

| Format | Library | Note |
| :--- | :--- | :--- |
| PDF | **`pdfjs-dist`** | Text layer first; a page with no extractable text falls to OCR ([ADR 0016](./decisions/0016-ocr-is-a-per-page-branch.md)) |
| Scanned PDF | **Tesseract** | Per-page branch, not per-document. Language cap of four is a CPU bound ([ADR 0035](./decisions/0035-ocr-language-cap-is-a-cpu-bound.md)) |
| `.docx` | **`mammoth`** | To HTML, then to markdown via `turndown` + `turndown-plugin-gfm` |
| `.xlsx` | **`read-excel-file`** | One `## Sheet: …` section per sheet, as a GFM table capped at `MAX_SHEET_ROWS`. Text is read untrimmed; an error cell (`#DIV/0!`) reads as empty, and a merged range's text appears once. Fixtures are committed files; a new one is written as a `.fods` source and converted with `soffice --headless --convert-to xlsx` |
| Chunking | **`@langchain/textsplitters`** | The one piece of that ecosystem in the repo |
| Token counting | **`js-tiktoken`**, and **`tiktoken`** in rag-service | Chunk sizing and metering, so `estimated_cost_micros` is booked from a count rather than a guess. Both use `cl100k_base`; rag-service's encoding file is pinned by SHA-256 and shipped in its image, never fetched at run time |

`.doc` is **not** parseable here — a real Word 97-2003 file is an OLE compound file rather than a zip — so it was removed from the document pipeline and stays storable only as a ticket attachment.

## **5. Inter-Service Communication & Task Transport**

```txt
+-----------------------------------------------------------------------------------+
|                                 INTER-SERVICE LAYER                               |
|                                                                                   |
|  +------------------------+   Sync gRPC (Protobuf)   +-------------------------+  |
|  | Node.js / TS Services  | <----------------------> |   Python RAG Service    |  |
|  +------------------------+                          +-------------------------+  |
|              |                                                    |               |
|              |         Async NATS JetStream Event Bus             |               |
|              +----------------------------------------------------+               |
+-----------------------------------------------------------------------------------+
```

| Communication Pattern | Technology | Implementation Detail |
| :--- | :--- | :--- |
| **Sync RPC (Cross-Language)** | **gRPC + Protocol Buffers (.proto)** | Shared binary protocol specs between TS and Python services for immediate direct queries. |
| **Async Domain Events** | **NATS** (core) + **JetStream** | Domain events (`ticket.created`, `document.uploaded`, …) are core NATS: at most once, with no redelivery. Where state exists, a scheduled sweep reconciles anything a dropped event left behind ([ADR 0041](./decisions/0041-durable-subjects-are-the-ones-with-nothing-to-reconcile-against.md)). JetStream holds two WorkQueue streams, `AUDIT` and `NOTIFICATIONS`, with idempotent consumers and a `DLQ` stream for messages past their delivery limit. |
| **Background Work Queues** | **BullMQ + Redis** | Handles heavy, asynchronous processing jobs (e.g., file chunking, bulk embedding pipelines) with retries and concurrency limits. |

## **6. Persistence, Caching & Data Storage**

| System Component | Technology | Description |
| :--- | :--- | :--- |
| **Primary Database** | **PostgreSQL 18** (one instance per schema-owning service) | Relational store for users, tickets, device sessions, audit logs, and document metadata. |
| **Vector Database** | **Qdrant** | Rust-powered ANN engine. **One collection per embedding model**, reached through an alias (`document_chunks__<model>`) that exists only once the collection is complete; a service whose model has no alias answers 503 rather than search a wrong or partial one. Within it, **payload-partitioned by tenant** — not a collection per tenant, which carries per-collection overhead that degrades past a few hundred. `organization_id` gets a payload index with `is_tenant=true` so Qdrant co-locates each tenant's points on disk. Filtered top-k is native: Qdrant estimates filter cardinality and either traverses HNSW skipping non-matches or exact-scans the matching subset, so a filtered query still returns k results rather than post-filtering down to fewer. |
| **In-Memory Cache & Bus** | **Redis 8** | Multi-purpose: HTTP caching (keyv), rate limiting, Socket.IO adapter, BullMQ queues, `storage-service`'s `PendingUpload` records, and the **AI quota counter** (`quota:{org}:{cycle}`) — the runtime spend check, since summing `ai_generations` on every request would be a growing scan on the hot path (RDM §1.14). |
| **Keyword Search (BM25)** | **PostgreSQL full-text search** (`tsvector` + GIN) | The lexical arm of hybrid retrieval, over `document_chunks.content_text`. Chosen over a separate search cluster because the text is already in Postgres and the tenant/department predicate is the same `WHERE` every other query uses — no second copy of the isolation rule in a second system. Qdrant's `MatchText` is a _filter_, not a ranker, so it cannot substitute; sparse vectors could, and are the documented upgrade path. |
| **Object Storage** | **Firebase Storage** (Google Cloud Storage) | One bucket, path-prefixed per tenant. Uploads are **presign → PUT direct to the bucket → confirm**: file bytes never pass through an application server. Owned exclusively by `storage-service`, the only holder of Storage-write credentials. See [ADR 0024](./decisions/0024-one-upload-mechanism.md). |

## **7. Security, Ingress & Infrastructure**

| Layer | Technology | Usage |
| :--- | :--- | :--- |
| **Ingress & Proxy** | **`ingress-nginx`** + **`helmet`** | Reverse proxy and SSL termination are the Ingress's ([ADR 0043](./decisions/0043-the-cluster-shape.md) — `k8s/ingress.yaml`, one controller and one `Ingress`, not a hand-written `nginx.conf`). **Response-security headers are the application's**, not the proxy's: `helmet` in `main.ts`, reading `security-headers.config.ts`, with a CSP written against the one HTML page this gateway serves (Swagger UI) — versioned with the code that decides what that page may load, and surviving a change of ingress controller. Every other response is JSON, including errors, so there are no error pages to style. |
| **Authentication** | **Email and password, Google sign-in, TOTP two-step** | Google sign-in through Firebase Authentication (the emulator in development and tests); auth-service verifies the ID token. Two-step is TOTP with backup codes, and required for a Super Admin. |
| **Rate Limiting** | **`@nestjs/throttler`**, with our own Redis storage (`common/throttler`, on ioredis) | Distributed rate limiting for REST and GraphQL, shared through Redis. Sockets have their own limits: a layered handshake limit and a per-event limit, counted by one atomic Redis script. |
| **Billing** | **Stripe** (`stripe@22`) | Subscriptions and the plan catalog. **Stripe owns what a plan costs; this system owns what it grants** (RDM Tables 40–41) — mirroring an amount would be two sources of truth diverging silently. Webhook idempotency is a UNIQUE constraint, not a check ([ADR 0026](./decisions/0026-stripe-webhook-idempotency.md)). |
| **Email delivery** | **`resend`** (Node SDK) | Domain E's email channel in both directions: notification-service sends through the Resend API with an idempotency key per send, and the gateway receives inbound mail as a Resend `email.received` webhook. Driven off NATS rather than gRPC — a caller never waits for a provider round trip. |
| **SMS delivery** | **`twilio`** | Domain E's SMS channel, same fire-and-forget shape. |
| **2FA** | **`otplib` + `qrcode`** | TOTP secrets and the enrollment QR. |
| **Metrics** | **`@prometheus-io/client`** | RED metrics per route, exposed on a **separate internal listener** rather than a route, so "unreachable from the internet" is a property of the process. |
| **Containerization** | **Docker & Kubernetes** | Multi-stage Docker builds; Docker Compose for local services; Kubernetes manifests in `k8s/`, rehearsed on minikube, with no production cluster yet. Ollama is a Compose service only (the `local-ai` profile): `k8s/` has no GPU workload. |
| **Infrastructure as Code** | **None yet** | There's no Terraform (or any IaC) in the repository, and no cluster runs today. `k8s/` holds plain manifests for any conformant cluster; the live demo runs on one PC with Docker Compose behind a Cloudflare Tunnel (`deploy/demo/`). |

## **8. Development, Testing & CI/CD Tooling**

- **Monorepo Manager:** Turborepo / NestJS CLI Workspace.
- **Testing:** the unit suite runs as three in-band halves (the web, the mobile app, the rest), since one process can't hold their module graphs together. **Maestro** flows drive the Android app on an emulator, by hand. **Jest** through `ts-jest` for unit and e2e suites (each e2e suite against a real stack: Postgres, Redis, NATS, Qdrant, the Firebase emulators, and fakes for Resend and Stripe); **pytest** for rag-service; the **gateway contract suite** (`test/gateway-contract/`), which runs the same rows against a gateway and holds the published API to them. **StrykerJS** mutation testing (`stryker.config.mjs`) measures whether the unit rows of `contracts`, `client-logic`, `core` and `nest-common` notice a changed line; each package has a score floor that only goes up.
- **Code Formatting & Linting:** ESLint (`eslint.config.mjs`), Prettier (`.prettierrc`) and `markdownlint-cli2` (`.markdownlint-cli2.jsonc`). **Enforced in CI, and on commit** — a `simple-git-hooks` pre-commit hook runs `lint-staged` on the staged files; CI's `static` job runs `lint`, `format:check`, `typecheck` and `proto:lint` on every pull request, and a failure there blocks the merge. The pre-PR checklist in §14.0 of [development-conventions.md](./development-conventions.md) lists the same commands to run locally.
- **CI/CD:** GitHub Actions, in two workflows. **`ci.yml`** runs on every pull request and on push to `main`: `static` (format, lint, typecheck, proto lint, markdown), `build`, `contract`, `images` (every Docker image builds and the gateway image boots), `stack` (the demo's Compose file builds every image and starts healthy), `unit` (one job per half: web, mobile, rest), `e2e`, `e2e-web` (Playwright), `web-vitals` and `python`; `sonar` reports to SonarCloud only from `main`. **`proto.yml`** runs on pull requests: generated-code drift and `buf breaking` against `main`. **`mutation.yml`** runs weekly and on manual dispatch, never on a pull request: one job per package, a full mutation run, the report uploaded as an artifact, failing under the package's floor. License declarations are checked by a unit test (`publish-safety.spec.ts`). **`cd.yml`** (build, push to Artifact Registry, apply the manifests) is **manual-dispatch only** until a cluster and its Google credentials are configured; releases are tagged by hand (`v1.0.0`), and `CHANGELOG.md` is written by hand.
