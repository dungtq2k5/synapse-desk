# **Enterprise Relational Data Model (RDM) Specification**

**System Name:** SynapseDesk Backend

**Database Engine:** PostgreSQL 18 — every container in `docker-compose.yml` runs `postgres:18.4-alpine`, and production uses one managed instance ([ADR 0043](./decisions/0043-the-cluster-shape.md)).

**ORM Target:** Prisma ORM **7.9+**. The floor is real, not cosmetic: every `schema.prisma` uses the `prisma-client` generator, declares its datasource with **no `url`** (the connection string lives in each service's `prisma.config.ts`), and connects through the `@prisma/adapter-pg` driver adapter. A Prisma 6 CLI does not read these schemas the same way.

## **1. Core Architecture Concepts & Clarifications**

### **1.1 Organizations vs. Departments (Multi-Tenancy Model & Request Scoping)**

* **organizations (Tenant Boundary):** Represents the top-level corporate entity or customer paying for the SaaS (e.g., *Acme Corp*, *TechGlobal Inc.*). Every single record in the system (users, tickets, documents) belongs to an organization. This guarantees strict multi-tenant data isolation.
* **Request Scoping & Data Isolation:** Every HTTP, GraphQL, or WebSocket request to the API server MUST carry an authenticated JWT token containing the `organization_id` and `user_id`. Every query on tenant data is scoped by that `organization_id` through `prisma.scoped(context)`, a Prisma `$extends` client that adds it to every read and bulk write and checks every create; the bare client needs a reason from a closed list, and a guard holds every service to it ([ADR 0053](./decisions/0053-every-query-on-tenant-data-goes-through-a-tenant-scoped-client.md)).
* **departments (Functional Sub-Units):** Represents internal operational groups within an organization (e.g., *IT Helpdesk*, *HR & Payroll*, *Billing*, *Legal*). Users can belong to multiple departments via the `user_departments` table, with one designated as their primary department. Departments are used for:
  1. **Ticket Routing:** A department *is* a queue. A ticket enters one only when it is **assigned** — the assignment records the department in `ticket_assignments.department_id` and caches it on `tickets.current_department_id`, which nothing else writes. Escalating a ticket changes its status, not its department; the AI can *suggest* a department, and an agent applies it by assigning.
  2. **Granular Knowledge Scoping:** Restricting document chunk retrieval during RAG queries based on all departments a user is affiliated with.

### **1.2 Many-to-Many Document Scoping (`department_documents`)**

To support flexible document access control across teams:

* **Organization-Wide Access:** If a document's `is_organization_wide` flag is set to `true`, all users and RAG queries within that tenant can access it.
* **Department-Scoped Access:** If `is_organization_wide` is `false`, the document is linked to one or more specific departments via the **`department_documents`** junction table.
* **RAG Retrieval Scoping Filter:** During vector retrieval in Qdrant/PostgreSQL, the system applies metadata filtering based on the organization and the user's assigned departments.

### **1.3 Conversation History Engine (`tickets` & `ticket_messages`)**

All conversation threads—whether between a customer/employee and the AI assistant (Tier 1) or between an end-user and a human support agent (Tier 2) are stored in **`ticket_messages`**.

* **Tier 1 (AI Self-Service):** When a user asks a question, a lightweight ticket record is created (or retrieved). The user's prompt and the AI's response are inserted into `ticket_messages` with `is_ai_generated = true`.
* **Tier 2 (Human Agent Escalation):** If the AI cannot resolve the issue and the user requests human help, the *same* ticket status changes to ESCALATED. When a human agent enters the thread, their replies are stored in `ticket_messages` with their `sender_id`.
* **Unified History:** This structure ensures a single chronological timeline of every interaction, allowing agents to see exactly what the user asked the AI before human intervention.

### **1.4 Relational DB vs. Vector DB (`document_chunks` & Citations)**

* **Vector DB (e.g., Qdrant):** Stores high-dimensional dense vector embeddings optimized for high-speed mathematical vector similarity search.
* **Relational DB (`document_chunks` in PostgreSQL):** Stores the relational ground truth:
  1. The raw text snippet (`content_text`).
  2. Sequential position (`chunk_index`, and `page_number` for PDFs — the citation's *"page 4"*).
  3. The link back to the parent `document_id`.
  4. The `vector_point_id` mapping directly to Qdrant.

**Why keep `document_chunks` in PostgreSQL?**

When the AI generates an answer, it must provide accurate, clickable citations (e.g., *"Source: 2026 Employee Handbook, Page 4, Paragraph 2"*). PostgreSQL handles metadata queries, join operations, and foreign key integrity far better than a vector database.

### **1.5 Purpose of `device_sessions`, `trusted_devices` & Security Features**

Two entities serve two distinct security purposes, each with its own lifetime:

1. **Active Session & Refresh Token Revocation:** Stores active refresh token hashes, client IP addresses, and user agents. If a user's laptop is stolen, they can click "Log out of all devices," which invalidates these session rows.
2. **2FA "Remember This Device" (`trusted_devices`, Table 47):** When a user completes Two-Factor Authentication (2FA), they can check "Remember this device for 30 days." A unique cryptographic token is issued to the browser, and its hash is stored as a `trusted_devices` row. Future logins on that browser bypass the 2FA prompt until `trusted_until` is reached. **The trust is its own row, not a session's,** because the two end at different times: a session lasts 7 days, ends at sign-out and is replaced on every refresh, while the trust lasts 30 days across however many sessions the browser has. A session names its device through `device_sessions.trusted_device_id`. **One browser can remember up to 5 accounts:** each account gets its own token and row, and the device cookie holds the list of tokens, newest last, the oldest dropped past five. A sign-in checks every token in the cookie against the account signing in, so one account's token never vouches for another.

**Refresh Token Rotation & Reuse Detection (`family_id` + `rotated_at`):**

Refresh tokens are single-use. Each `/auth/refresh` call issues a new token and marks the presented row spent by setting `rotated_at`, while carrying `family_id` forward unchanged. This yields the standard OAuth 2.0 BCP replay defense:

* **The spent row is kept, not deleted.** This is the entire mechanism. If a rotated row were deleted, a stolen token replayed later would simply look like an *unknown* token — indistinguishable from a typo or an expired login, and silently ignored. Because the row survives with `rotated_at` set, the server can tell "this token was genuinely issued and has already been used," which is only possible if two parties hold it.
* **The spend is conditional (`rotated_at IS NULL`),** so of several requests presenting one token at once exactly one rotates.
* **A rotated token presented again within ten seconds, while its successor is unused, gets that same successor** ([ADR 0054](decisions/0054-a-rotated-refresh-token-presented-again-within-ten-seconds-gets-the-same-successor.md)): a lost answer, a retry or a second tab keeps the session. The successor is kept for that window sealed under the old token (`successor_sealed`), which the server holds only as a hash. Past the window, or once the successor was used, it is reuse.
* **On reuse, revoke the family, not the row.** By the time a replay is observed, the legitimate client and the attacker have both been issued tokens in the same lineage, and there is no way to tell which is which. Revoking every row sharing that `family_id` logs both out and forces a fresh authentication that the attacker cannot complete.
* **Trust survives rotation, and a sign-out.** A refresh copies only `trusted_device_id`, a plain link, onto the successor row; nothing about the trust is on the session, so rotating or deleting session rows leaves it alone. On reuse, the family's revocation also deletes the trusted device it names: whoever replayed the token likely holds that browser's device cookie too.

**Why SHA-256 and not bcrypt/Argon2 for these hashes:**

`refresh_token_hash`, `trusted_devices.token_hash`, `password_reset_tokens.token_hash` and `user_invitations.token_hash` are all UNIQUE columns looked up **by value** — the server receives a token and must find its row in one indexed read. bcrypt and Argon2 embed a random salt, so the same input hashes differently every time and could never be found by such an index; verification would require scanning every row and comparing one by one. SHA-256 is the correct choice here, not a compromise: these are 32 bytes of cryptographic randomness, and the slow-KDF family exists to protect *low-entropy human passwords* from offline guessing — a threat that does not apply to a 256-bit secret. `users.password_hash` remains Argon2/bcrypt, where that threat is real. Hex SHA-256 is fixed-width, hence VARCHAR(64).

**This reasoning covers those four columns and no others.** The two columns holding a code a *human types* — `otps.code_hash` and `two_factor_backup_codes.code_hash` — are found by index and only then compared, so they are not looked up by value and use a slow KDF instead — salted **scrypt**, via `hashCode()`. Passwords are the third case, bcrypt. The rule behind all three is §8.1 of [development-conventions.md](./development-conventions.md): *pick the hash by how the value is looked up*.

### **1.6 Standard Audit & Soft-Delete Fields Policy**

To support enterprise compliance, legal hold requirements, and prevent accidental data loss:

* **Timestamps are named for the event they record, and only rows edited in place carry `updated_at`.** Most tables stamp a row's creation as `created_at`, but where the row *is* an event the column is named for that event instead — `ticket_status_changes.changed_at`, `user_departments.assigned_at`, `billing_events.processed_at`, the rollups' `computed_at`. So read a table's own dictionary below rather than assuming `created_at` exists. `updated_at` appears only where rows are edited in place: append-only tables such as `audit_logs` and `ticket_status_changes` have none because nothing updates them, and `ticket_messages` records an edit as `edited_at`. Timestamps are `TIMESTAMPTZ` with one exception — `job_runs` (Table 38).
* **Soft Deletes on Core Business Entities:** Operational tables (`users`, `documents`, `tickets`, `departments`, `organizations`) **MUST NOT** be hard-deleted from the database via SQL DELETE. Instead, they use:
  * `deleted_at` (TIMESTAMPTZ, Nullable): NULL means active; a timestamp indicates when it was soft-deleted.
  * `deleted_by_id` (UUID, Nullable): FK pointing to `users.id` who deleted the record.
* **Why Soft Delete?** If an administrator deletes a document, historical support tickets that cited that document must still preserve their relational integrity and citation logs.

### **1.7 Platform Super Admins vs. Tenant Users**

The system distinguishes two classes of identity:

* **Tenant User:** `users.organization_id` is set and `is_super_admin = false`. Every query is scoped to that `organization_id` by the middleware described in 1.1.
* **Platform Super Admin:** `users.organization_id` is NULL and `is_super_admin = true`. Employed by the SaaS provider to operate across tenants (onboarding, suspension, platform configuration). Their actions write `audit_logs` rows with a NULL `organization_id`, since no single customer owns the event.

The two conditions are kept in lockstep by a CHECK constraint (see Table 3) so an orphaned user record can never be mistaken for a platform operator.

### **1.8 Tenant Lifecycle, Quotas & Metering**

* **Lifecycle:** `organizations.status` gates tenant-wide access — PENDING_ONBOARDING (signed up, setup incomplete), ACTIVE (normal), SUSPENDED_PAST_DUE (payment failure; read-only or blocked), FROZEN (platform maintenance or compliance hold).
* **Seat & Storage Quotas:** `max_agent_seats` is checked before issuing an agent invite, counting **active agents + outstanding PENDING invitations** — counting only active agents would let an admin send 50 invites against 10 seats and blow the quota the moment they are accepted. The same total is re-checked at acceptance, since seats may have filled in the interim. Expired invitations release their reservation automatically (Table 28). `max_storage_bytes` is checked against the sum of `documents.file_size_bytes` before accepting an upload.
* **AI Token Metering:** `monthly_ai_token_budget` is enforced against the tenant's spend since `billing_cycle_start`, summed from **`ai_generations` (Table 29)** — *not* from `ticket_messages`, which only ever sees chat answers and is blind to drafts, summaries, classifications and embeddings. Reaching the cap disables AI generation while leaving human Tier 2 support fully available; the per-surface consequences of that, and why the runtime check is a Redis counter rather than this sum, are §1.14.
* **Security Governance:** `enforce_two_factor` forces every user in the tenant through 2FA enrollment at login. `allowed_email_domains` restricts which email domains may auto-join the tenant at signup.

### **1.9 Short-Lived Credential Flows (`otps` & `password_reset_tokens`)**

Three flows need a single-use secret that lives outside the JWT lifecycle. They are deliberately split into two tables because their delivery channel, format, and threat model differ.

* **`otps` (numeric codes, user-typed):** A 6-digit code delivered to a channel the user must prove they control — email (purpose = EMAIL_VERIFICATION) or SMS (purpose = PHONE_VERIFICATION). Because the code is short enough to guess, the row carries its own brute-force counter: every failed verification increments `attempts_count`, and once it reaches `max_attempts` (default 5) the handler sets `is_used = true`, burning the code and forcing a new request. Only `code_hash` is stored, never the plaintext.
* **The target column:** The code is bound to the *exact* address or number it was sent to, stored separately from `users.email / users.phone_number`. This is what makes a **change-of-address** flow safe: a user requesting a new phone number gets an OTP with target = the new number, and `users.phone_number / is_phone_verified` are only written after that specific code verifies. A code issued for one target can never validate a different one.
* **`password_reset_tokens` (opaque links, machine-generated):** A high-entropy token embedded in a reset URL, so it needs no attempt counter — guessing is infeasible. `token_hash` is UNIQUE, which makes lookup a single indexed read and makes token collision a database-level impossibility. `ip_address` and `user_agent` record where the reset was requested from; both are surfaced in the reset email ("this request came from Chrome on macOS") so a victim can recognize an attack, and are copied into `audit_logs`.
* **Shared invariants:** Both tables are consumed once (`is_used`) and expire (`expires_at`) — a row is valid only when `is_used = false AND expires_at > NOW()`. Both hard-delete via `ON DELETE CASCADE` from `users`, since an expired secret has no historical or compliance value. A scheduled job prunes rows past `expires_at`. Successfully consuming a password reset revokes every `device_sessions` row for that user.
* **Hashing choice differs between the two:** `password_reset_tokens.token_hash` is SHA-256 because it is a UNIQUE column looked up *by value* (§1.5). `otps.code_hash` is **not** — it is found via the `(user_id, purpose)` index and only then compared — so it uses a slow KDF: **scrypt**, `N=2^14`, `r=8`, `p=1`, stored as `scrypt$N=…,r=…,p=…$<salt>$<key>` with the parameters in the string, so a future change verifies old rows with their own parameters. A 6-digit code has ~20 bits of entropy, exactly the low-entropy case a KDF exists for. The `attempts_count` ceiling is the online defense; the KDF is the offline one should the table ever leak. This is why `code_hash` is VARCHAR(255) rather than the fixed VARCHAR(64) of the SHA-256 columns. `two_factor_backup_codes.code_hash` is the same function for the same reason, compared across the user's live rows.
* **Why not one generic tokens table?** A single table would force the numeric-code attempt counters and the URL-token provenance columns to be nullable for half its rows, and would let a low-entropy 6-digit code be presented where a high-entropy reset token is expected. Separate tables make that class of confusion unrepresentable.

### **1.10 Multi-Tenant Identity & Email Scoping**

`users.email` is unique **per tenant**, not globally. The pair `(organization_id, email)` is the identity key.

**Why.** A globally unique address makes one human equal to one tenant, permanently, and that breaks three flows the product depends on:

1. **Contractors and consultants.** An outsourced support specialist at `agency.com` serving two client tenants cannot exist under a global constraint — yet cross-domain users are the main reason the invitation flow exists at all (their address never matches `allowed_email_domains`, so they can never self-register).
2. **Re-hires and inherited mailboxes.** Soft-deleting a departing employee retains the row (§1.6), which under a global unique index keeps their address locked forever. A returning employee, or a new hire inheriting a shared mailbox such as `support@acme.com`, hits a confusing conflict with no remedy short of a hard delete the system deliberately never exposes.
3. **Tenant offboarding.** Soft-deleting a tenant leaves every one of its users holding their addresses hostage against any future tenant.

**How it is enforced.** Three partial unique indexes — partial, so **none** can be declared in `schema.prisma` (Prisma's `@@unique` compiles to a full index with no `WHERE` support). All three are applied by `applyPartialIndexes()` in the auth-service seed, so that `db push --force-reset` cannot silently drop them and leave a schema that *looks* correct with the constraint gone:

* **`users_org_email_key`** — `(organization_id, email) WHERE deleted_at IS NULL`. The `deleted_at` filter is what frees an address when a user is deactivated, fixing the re-hire case.
* **`users_super_admin_email_key`** — `(email) WHERE organization_id IS NULL AND deleted_at IS NULL`. Postgres does not treat NULLs as equal, so Super Admins need their own guard — the identical split already applied to `roles.name` (Table 5).
* **`user_invitations_pending_key`** — `(organization_id, email) WHERE status = 'PENDING'`. One outstanding invite per address per tenant; a revoked or expired one must not block a fresh one.

**Addresses are normalized with `normalizeEmail()` (trim + lower-case) at *every* entry point** — register, login, invite, forgot-password, Google sign-in, seed. The index is byte-exact: if one path lower-cases and another does not, `John@acme.com` and `john@acme.com` become two rows in one tenant and the constraint never fires.

**What it costs: login is no longer unambiguous.** `POST /auth/login` receives an address that may resolve to accounts in several tenants, so the flow gains a disambiguation step:

1. Load every non-deleted user row matching the lower-cased address (across tenants).
2. Verify the supplied password against each candidate. **Always evaluate every candidate** — short-circuiting on the first match leaks, by response time, how many tenants an address belongs to.
3. **Zero** matches → generic `401`. Never reveal whether the address exists.
4. **Exactly one** match → issue the session as before. This is the overwhelmingly common path; a normal employee never sees step 5.
5. **More than one** match (the user reused a password across tenants) → return `{ requiresTenantSelection: true, tenantSelectionToken, tenants: [{ id, name, slug }] }`. The client re-posts to `POST /auth/login/tenant` with the chosen `organization_id`.

`tenantSelectionToken` is a short-lived (5 min) signed token carrying the already-verified candidate user ids. It is what stops the selection endpoint from becoming an unauthenticated "which tenants own this address?" oracle — the tenant list is only ever emitted *after* a password has verified.

**Ordering against 2FA.** Tenant selection resolves first, then the 2FA challenge, because `organizations.enforce_two_factor` is a per-tenant setting and cannot be evaluated before the tenant is known.

**Other flows that inherit the ambiguity:**

* **Password reset** (`POST /auth/password/forgot`) — one address may map to several accounts. Issue one `password_reset_tokens` row per matching user and send a **single** email containing one clearly labeled link per organization. The response stays `202` regardless, preserving the no-enumeration guarantee.
* **OAuth callback** — the provider returns a verified address, not a tenant. Resolve the tenant from the `state` parameter seeded at initiation (org slug or invitation token); fall back to the same tenant-selection response when the address matches multiple tenants.
* **Registration** — the "already registered" check narrows from *this address exists* to *this address exists **in the tenant being joined***.

**The index is the enforcement; the service check is the error message.** Application-layer pre-checks remain necessary for a good `409`, but they are **not** what makes a duplicate impossible — two concurrent registrations can both read "no conflict" and both insert. Only the index closes that race, which is why the `P2002` catch around the insert is mandatory rather than defensive.

### **1.11 Invitations (Table 28)**

Tokenized offers of tenant membership, keyed to `(organization_id, email)` rather than a `user_id` — the recipient has no account yet, which is the entire point: invitations exist mainly to onboard people whose email domain does **not** match `allowed_email_domains`, so they could never self-register.

`role_ids` / `department_ids` are **proposals**, stored as arrays rather than FK relations and validated at redemption: anything deleted during the window is skipped and reported, never fatal. A department deleted on day 3 must not strand a legitimate invitee on day 6.

PENDING invitations **reserve seats** against `organizations.max_agent_seats` (§1.8); expiry is what releases the reservation. Invitations transition to `EXPIRED` rather than being deleted, so the onboarding funnel stays measurable — "16 of 47 invitees never accepted" is a metric, not garbage.

### **1.12 Notification Fan-Out & Real-Time Delivery (Tables 23–25)**

Domain E turns a domain event into (a) a durable per-recipient feed row and (b) a live push to whatever sockets that user has open. The three tables split by *what changes independently*:

* **`notifications`** — one row **per recipient**, not per event. A ticket assigned to an agent and watched by three others is four rows. Fan-out at write time makes the feed query a single indexed `WHERE recipient_id = $1`, which is the query that runs on every page load; the alternative (one event row + a join to compute visibility) makes the hot path the expensive one.
* **`notification_deliveries`** — one row per (notification, channel). Separate because *sent* and *read* are different facts on different clocks: an email can be `DELIVERED` while the notification stays unread for a week, and a `SKIPPED` row with `skip_reason = 'QUIET_HOURS'` is an auditable decision rather than a silent drop.
* **`notification_preferences`** — resolved per (type, channel) with fallback: exact match → `('*', channel)` → hard-coded default. Storing only explicit overrides keeps a new user's preference set empty rather than pre-populated with dozens of rows that then drift from the defaults they were copied from.

**Idempotency is not optional.** NATS JetStream is at-least-once, so the same `ticket.assigned` can arrive twice. `notifications.event_id` carries the producer's event id under `UNIQUE (recipient_id, event_id) WHERE event_id IS NOT NULL` — the consumer upserts on it. Without this, every redelivery is a duplicate toast.

**Grouping is what keeps the feed usable.** Twelve messages on one ticket collapse into one row via `group_key` (`ticket:123:message`) with `group_count` incremented, rather than twelve rows. This is why the WS contract needs a `notification:updated` event alongside `notification:new` — a coalesced update must edit the existing toast in place, and a client that only knows `new` will stack twelve of them regardless of what the database did.

**Read state is per-row and therefore cross-device.** One user may hold several sockets (laptop, phone, second tab), all joined to `user:{userId}`. Marking a notification read on one must push `notification:read` to the rest, or the badge count silently disagrees between devices until a refresh. The same reasoning makes `notification:unread-count` worth pushing rather than polling — a locally incremented counter drifts the moment two devices act.

**No `deleted_at` (exception to §1.6).** Notifications are inherently ephemeral: `archived_at` handles user dismissal and `expires_at` drives the pruning job. Soft-delete exists to preserve referential integrity for things that get cited later; nothing cites a notification.

### **1.13 Cross-Service References Carry No Database Foreign Key**

Every table below marked **FK ➔ `users.id`**, **FK ➔ `departments.id`**, or **FK ➔ `organizations.id`** is annotated that way for readability — it names the *logical* relationship — but only tables that live inside `auth-service`'s own database (`postgres_auth`) can enforce it as a real Postgres constraint. `tickets`, `ticket_messages`, `ticket_assignments` (Domain B) and `ai_response_feedbacks`, `audit_logs` (Domain D, owned by `ticket-service` per the service ownership map) live in a **separate physical database**, `postgres_ticket`. Postgres cannot enforce a foreign key across databases, full stop — this is not a gap to close later, it is the correct shape for service-per-database.

**The obligation this creates, in place of a constraint:**

1. **Validate at write time, over gRPC, not at read time via FK.** Before `ticket-service` inserts a ticket, it calls `auth-service`'s `UserService.GetUser` to confirm `author_id` resolves in the caller's tenant. Before an assignment, `DepartmentService.GetDepartment` for the target department. This check happens once, at the moment the id is accepted into a write — never again afterwards.
2. **Never re-validate after the write, and never build a job to detect "orphans."** `users`, `departments` and `organizations` are **never hard-deleted** (§1.6) — only soft-deleted — so a reference recorded once remains resolvable forever. A locked agent's historical tickets still correctly show who handled them. There is no dangling-reference case for a reconciliation job to find, because the thing that would normally cause one (hard delete) cannot happen.
3. **`ON DELETE CASCADE` / `SET NULL` annotations on these columns are aspirational, not literal.** They describe what the *application* does when it observes the referenced row change state (e.g., a soft-deleted user's `deleted_by_id` references elsewhere are left alone, since nothing enforces the alternative) — read them as intent, not as DDL that exists on the `ticket_messages`/`tickets`/`ticket_assignments` tables themselves.

Full reasoning: [ADR 0022](./decisions/0022-no-cross-service-fks.md).

### **1.14 AI Metering, Cost and the Quota Gate (Table 29)**

**Every LLM and embedding call is logged to `ai_generations`.** Not just the ones that produce a visible message — drafts, summaries, classifications, greeting-intent checks, query reformulations and ingestion embeddings are all real spend, and a budget that cannot see them is not a budget.

**Meter money, not tokens.** `monthly_ai_token_budget` is denominated in tokens, and cost per token varies by an order of magnitude across model tiers. If a tenant's generation model changes, the same token count costs several times the money — the quota stops describing cost and starts protecting a number that no longer means anything. `ai_generations.estimated_cost_micros` is therefore computed at write time from `model_name` and the token counts, and **the budget is enforced against cost**. The column name `monthly_ai_token_budget` is kept for continuity; read it as "the tenant's monthly AI allowance," denominated internally in micros.

*(The lighter alternative — exposing model **tiers** rather than models, each with a multiplier applied to metered tokens: `FAST = 1×`, `QUALITY = 8×` — keeps the token unit and prevents a tenant pinning a model that later gets deprecated. Either approach works; what does not work is letting model choice float while budgeting raw tokens.)*

**The runtime check cannot be the definition.** `SUM(estimated_cost_micros) WHERE organization_id = ? AND created_at > billing_cycle_start` is the *correct definition* of spend and an *unacceptable* hot-path query — a growing scan on every AI request. Enforcement is:

* **Runtime gate:** a Redis counter keyed `quota:{organizationId}:{billingCycleStartEpoch}`, incremented after each generation. O(1), and the cycle in the key means a cycle roll invalidates it for free.
* **Reconciliation:** a scheduled job re-derives the sum from `ai_generations` and raises the counter to it when the counter is behind. It never lowers the counter: a counter above the ledger plus the spend still waiting in rag-service's outbox means spend was lost or mispriced, and is logged as an error rather than handed back to the tenant. Redis is the fast answer; the ledger is the true one.

**Charging and recording are two operations, and only one of them may be asynchronous.** The natural implementation writes the ledger row and bumps the counter in one fire-and-forget call — and that reopens the hole the counter exists to close. If the counter increments asynchronously, N concurrent requests during a burst all read the same stale value, all pass the gate, and all spend; reconciliation discovers it afterwards, which is after the money is gone. The split:

| Operation | Latency budget | Failure mode |
| :--- | :--- | :--- |
| **Charge** — `INCRBY quota:{org}:{cycle}` | **Synchronous, awaited.** Sub-millisecond, safe on the hot path | Redis down → fail closed on the gate, not silently open |
| **Record** — the durable `ai_generations` row | Off the answer's path, but durable: rag-service queues it in an outbox in Redis and retries until the ledger commits it; ingestion awaits its own writes | Retried until committed, keyed by a caller-minted generation id so a retry is the same row. Lost only when Redis and the ledger are both down, and then logged as spend lost |

The consequence for a service that spends: it increments Redis **directly**, not through the service that owns the ledger table. A cross-service hop to charge would put a network round trip on every AI request to save duplicating one key format — the wrong trade. The key format is therefore a shared constant with a contract test on both sides, since it now has a TypeScript and a Python implementation.

**Canceled work still spent money, and the naive implementation loses exactly those rows.** A canceled chat stream fires a `CANCELLED` ledger write — but if that write is a child task of the request being canceled, cancellation kills it too. Partial generation is real spend, so the ledger write must survive its parent (`asyncio.shield`, or an out-of-band queue). Worth stating because the obvious implementation is the broken one and it fails silently in the direction of under-counting.

**Reaching the cap is an operational event for the tenant, not a billing footnote.** If self-service is deflecting 70–80% of questions, disabling AI means **every one of those questions becomes a ticket** — a 3–5× overnight spike in agent queue volume. Threshold alerts must say that in those words, because "you have used 80% of your AI budget" prompts nobody to act, while "at 100%, all self-service questions will route to your agents" does.

* **Ladder:** 80% / 95% / 100%, to users holding `organization.update`, not the whole tenant. Checked on every charge ingestion makes, after every ledger row rag-service's spend commits, and by the hourly reconciliation, which also covers a charge whose row never arrived.
* **Idempotency comes free from the existing schema.** `notifications.event_id` under `UNIQUE (recipient_id, event_id)` (Table 23) with `event_id = "quota:{organizationId}:{billingCycleStartEpoch}:{threshold}"` fires each threshold exactly once per cycle with no extra bookkeeping — and because `billing_cycle_start` is in the key, a cycle reset re-arms every alert automatically.
* **100% uses `priority = CRITICAL`** so it bypasses quiet hours and digest batching (Table 25).

**Per-surface behavior at the cap** — decided here rather than discovered at runtime:

| Surface | At cap |
| :--- | :--- |
| `POST /tickets/:id/ai/draft`, `/classify`, `/suggestions` | **402.** The agent works manually. No product change, no data loss. |
| `POST /tickets/:id/ai/summary` — **manual** | **402.** Discretionary. |
| `/ai/summary` — **auto-invoked on escalation** | **Allowed, inside a bounded grace of 10% over budget**, then 402 like the rest. See the compounding-failure note below. |
| `POST /chat/conversations/:id/messages` | **Persist the user's message, then auto-escalate** — route to `default_department_id` and tell the user a human will respond. "AI disabled" alone would leave a question sitting unanswered, which is worse than a slower answer. |
| Greeting detection, Layer 2 | **Stops** — it is an LLM call. Regex-only; anything unmatched is treated as factual and follows the escalation path above. (Layer 1 and the greeting *reply* are free at any budget — see below.) |
| `POST /knowledge/search` | **Degrades to lexical-only, HTTP 200 with `degraded: "LEXICAL_ONLY"`.** The FTS arm needs no embedding and therefore costs nothing, so a Knowledge Manager can still confirm a document is indexed and reachable while the tenant is capped. A flat 402 would take away corpus diagnostics at the exact moment someone is trying to understand what happened. |
| `POST /knowledge/ask` | **402.** Retrieval could degrade as above, but the answer is a generation and there is no free version of it. |
| Ingestion embeddings | **`ingestion_jobs` stay `QUEUED`, resumed at cycle roll.** Not failed: a tenant who overspends on chat should not lose the ability to onboard documents, and failing the job would discard work already done. The intent — stop spending — is honored either way. |

**At the cap, two failures compound, and the naive reading treats them as independent.** Deflection stops, so ticket volume spikes 3–5× — and every one of those tickets arrives *without* an AI summary, because `/ai/summary` is an AI surface too. Agents get several times the work with none of the context that makes them fast. Hence the grace row above: an escalation summary is among the cheapest calls the system makes and has the highest marginal value precisely when the queue is flooded, so it is the one surface worth letting run past the line. The grace is **bounded at 10%** rather than unlimited, because an unbounded exemption is not a cap. If the tenant burns through the grace as well, summaries stop too and the 100% alert says so.

**The greeting reply is a lookup, not a generation.** Detecting a greeting with a free regex and then paying an LLM to answer *"Hi! How can I help?"* spends money to produce one of about six sentences. The reply comes from a canned multilingual response table keyed by the language Layer 1 already detected: zero cost, zero latency, unaffected by the cap, and no ledger row because there is no spend. `purpose` therefore has no `GREETING_REPLY` value — if canned replies ever prove too rigid to ship, adding the value and ledgering it is the change, not leaving an unmetered call in place.

**Why `default_department_id` exists (Table 1).** The chat-at-cap row above needs a routing target, and the AI classifier that would normally choose one is disabled by the same condition. Without a configured default the fallback is the tenant's oldest active department; with no departments at all, the ticket lands unassigned in the org-wide queue rather than failing to escalate. **Today the fallback is all there is:** `default_department_id` is not built, so every escalation of a ticket with no department (a failed or lost answer, the AI cap, "Ask a person") goes to the oldest active department, written only while the ticket still has none.

### **1.15 Billing, Entitlements and AI Tiers (Stripe, Table 30)**

**Two things that sound like one.** *Plan management* — who is on Starter vs Pro, what it costs, when it renews, whether the card cleared — is Stripe's job and is not modeled here. *Entitlements* — what a plan actually grants — are the five columns on Table 1. Stripe does not replace them; **it becomes the machine that writes them.**

**Two Stripe ids, plus the subscription's state.** `stripe_customer_id` and `stripe_subscription_id` identify the customer. Beside them, the webhook writes the subscription's **state**, as it already writes `status`: `stripe_price_id`, `current_period_end` and `cancel_at_period_end`, from every `customer.subscription.*` event (renewals and portal cancel toggles included). So the billing page reads Postgres and works while Stripe is down. What stays out is the **catalog**: plan names and feature lists mirrored from Stripe would diverge the first time someone edits them in the dashboard.

**The webhook is the entitlement writer, and it is the whole integration:**

```txt
customer.subscription.created | updated | deleted
   → map price id → { max_agent_seats, max_storage_bytes,
                      monthly_ai_token_budget, ai_model_tier }
   → set billing_cycle_start = subscription.current_period_start
   → map subscription.status → organizations.status
```

* **`billing_cycle_start` follows Stripe's `current_period_start`.** This changes the meaning of an endpoint that already exists: `POST /platform/organizations/:id/billing-cycle/reset` stops being routine tenant administration and becomes **break-glass only**, since a manual roll now desynchronizes the quota window from the invoice period. The endpoint stays — it is genuinely useful when a tenant is owed a reset after an incident — but it writes an audit row and says what it is.
* **The cycle epoch is load-bearing.** It is in the Redis quota key (§1.14), so anything that writes `billing_cycle_start` implicitly re-arms every quota threshold alert and zeroes the counter. That is the desired behavior at a genuine renewal and a silent budget grant if it fires by accident — which is the second reason the manual endpoint is now break-glass.
* **`SUSPENDED_PAST_DUE` already is Stripe's `past_due`.** The tenant lifecycle enum was designed before billing existed and maps onto Stripe's subscription statuses without modification; §0.4's lifecycle gate is the enforcement mechanism that was already built for it. Mapping: `active | trialing → ACTIVE`; `past_due | unpaid → SUSPENDED_PAST_DUE`; `canceled | incomplete_expired → FROZEN`.

**Webhooks are at-least-once and arrive out of order, so entitlement writes need two guards** — this is the part that fails quietly and expensively:

* **Idempotency:** `billing_events.stripe_event_id` is `UNIQUE`. A redelivered event is a duplicate-key violation, not a second write.
* **Monotonicity:** a write is applied only if the event's `created` timestamp is newer than the last one processed for that subscription. Without this, a delayed `subscription.updated` carrying yesterday's Starter plan can land *after* today's upgrade to Pro and silently downgrade a paying tenant — the failure surfaces days later as "why did our seat limit drop?" with no error anywhere.

**Why AI tiers are deferred until after Stripe, despite being easy.** Not for §1.7's stated reason — "you cannot tune what you cannot measure" is correct for RRF weights and wrong for model tier, which is a price/quality trade a customer understands without any eval set. The real reason is that **a tier without billing is a support ticket**: "upgrade me" becomes a manual column edit by someone with database access. Once the webhook exists, the tier is one column behind an indirection that already exists, and it is the easiest thing in the product to sell.

**What Domain C must do now, and it is the only part that is expensive later.** Every model choice reads `settingsFor(organizationId).generationModel`, resolved from `ai_model_tier` with a global default — never a model-name literal at a call site. Doing this while writing the call sites costs roughly an hour of discipline; retrofitting it means auditing every LLM invocation across two services in two languages. **This is the one piece of the tier feature that is non-negotiable during Domain C**, and it is why `ai_model_tier` exists as a column before anything reads it.

*(The decision to meter `estimated_cost_micros` rather than raw tokens — §1.14 — is what makes a premium tier possible at all. Under token budgeting, adding a tier means re-deriving every historical figure and redefining what the budget column means. That door was closed correctly, before it cost anything.)*

---

## **2. Detailed Data Dictionary & Schema Specification**

```txt
| SYNAPSEDESK DOMAINS |

[ Domain A: Tenant & User ]  ---> organizations, departments, users, user_departments, roles, permissions,
                                  user_roles, role_permissions, device_sessions, trusted_devices, two_factor_backup_codes,
                                  otps, password_reset_tokens, user_invitations, subscription_plans,
                                  subscription_plan_prices
[ Domain B: Support Engine ] ---> tickets, ticket_messages, message_attachments, ai_summaries,
                                  ticket_assignments, ticket_status_changes, ticket_read_states,
                                  inbound_emails, ticket_create_claims, confirmed_attachments
[ Domain C: Knowledge & RAG] ---> documents, department_documents, document_chunks, ingestion_jobs,
                                  document_flags, conflict_verdicts
[ Domain D: Analytics,      ---> ai_response_feedbacks, audit_logs, ai_generations, billing_events,
    Feedback & Compliance  ]      ticket_daily_stats, agent_daily_stats, ai_generation_daily_stats,
                                  analytics_exports, job_runs, limit_alert_generations,
                                  projection_cursors
[ Domain E: Notifications ] ---> notifications, notification_deliveries, notification_preferences,
                                  inbound_auto_replies, webhook_endpoints, webhook_deliveries,
                                  device_tokens
```

**51 tables**, across four Postgres databases — one per owning service, with no cross-database foreign keys (§1.13). Two are replicated per-service rather than shared, so a service can record its own state without a cross-service write: `job_runs` (Table 38) exists **four times**, once in every service database; `limit_alert_generations` (Table 42) exists **twice**, in `postgres_auth` and `postgres_ingestion`.

Table numbers are **stable identifiers, not reading order** — they are cited from other documents (`api-endpoints-plan` §0.5, §1.1, §1.6, §9, §11) and from code docblocks, so a table keeps its number for life. Tables added after the original 1–25 were assigned are placed in their *domain's* section rather than at the end, which is why the sequence reads **1–9, 47, 10–12, 28, 40–41, 13–16, 26, 31–33, 17–20, 27, 48, 21–22, 29–30, 34–38, 42, 46, 23–25, 39, 44–45, 43**:

| Late addition | Sits in | Why it was added |
| :--- | :--- | :--- |
| **Table 26** `ticket_assignments` | Domain B | Assignment history — who held a ticket, when, and why it moved |
| **Table 27** `document_flags` | Domain C | Content-quality signals; replaced the un-backed `documents/stale` idea |
| **Table 28** `user_invitations` | Domain A | Invitations had endpoints but no table |
| **Table 29** `ai_generations` | Domain D | Every LLM call except chat answers was unmetered spend, and draft acceptance was uncomputable |
| **Table 30** `billing_events` | Domain D | Stripe webhooks are at-least-once and unordered; entitlement writes need idempotency and a monotonic guard (§1.15) |
| **Table 31** `ticket_status_changes` | Domain B | A status history built from a fire-and-forget NATS subject has holes whenever the broker is down ([ADR 0040](./decisions/0040-ticket-status-history-is-a-table-not-a-trail.md)) |
| **Table 32** `ticket_read_states` | Domain B | Unread badges need a per-user watermark; per-message receipts answer a question nobody asked |
| **Table 33** `inbound_emails` | Domain B | Providers retry, so a redelivery must be a duplicate-key violation rather than a second ticket |
| **Table 34** `ticket_daily_stats` | Domain D | A quarter-wide dashboard aggregation ran on the table serving ticket creation ([ADR 0009](./decisions/0009-rollups-are-plain-tables.md)) |
| **Table 35** `agent_daily_stats` | Domain D | Per-agent figures, kept out of Table 34 so agent count does not multiply every unrelated metric |
| **Table 36** `ai_generation_daily_stats` | Domain D | Not an optimization — Table 29 is retention-rolled, so this is the only durable record of AI spend |
| **Table 37** `analytics_exports` | Domain D | `GET /analytics/export` creates a job and produces a file; an export is a snapshot and needs somewhere to record what it was taken from |
| **Table 38** `job_runs` | Domain D | A failed job at least logs; a job that never runs logs nothing at all |
| **Table 39** `inbound_auto_replies` | Domain E | A mail-loop guard in Redis is a guard a flush removes, re-opening the exchange it exists to close |
| **Table 40** `subscription_plans` | Domain A | Plan entitlements moved from a code constant to a table a Super Admin can edit, joined to Stripe |
| **Table 41** `subscription_plan_prices` | Domain A | One Product has many Prices (monthly, annual, currencies); keying the catalog by price would duplicate entitlements that then drift |
| **Table 42** `limit_alert_generations` | Domain D | A counter that must step past Domain E's permanent `event_id` guard cannot itself live in a store a flush empties |
| **Table 43** `device_tokens` | Domain E | A push token outlives every session, so it cannot share `device_sessions`' revoke-with-the-family lifetime |
| **Table 44** `webhook_endpoints` | Domain E | Outbound webhooks are tenant configuration, not a user preference — `WEBHOOK` is deliberately absent from `PREFERENCE_CHANNELS` |
| **Table 45** `webhook_deliveries` | Domain E | `notification_deliveries` answers "did we tell this person"; a webhook tells an integration, and the two are anchored to different things |
| **Table 46** `projection_cursors` | Domain D | A counter updated with `+=` is only correct if no interval is projected twice; an overlapping window had inflated chunk usage roughly fourfold |
| **Table 47** `trusted_devices` | Domain A | "Remember this device" lasts 30 days across sign-outs and refreshes; on a session row it died with the session, and its unique hash broke rotation |
| **Table 48** `conflict_verdicts` | Domain C | A conflict check stopped partway keeps what it judged, so a pair of passages is judged, and paid for, once |
| **Table 49** `ticket_create_claims` | Domain B | A create whose answer was lost was retried while the first was still confirming its files, and the retry made a second ticket without them |
| **Table 50** `confirmed_attachments` | Domain B | Confirming files at send held the write for seconds per file; a file confirmed at upload needs a record until a write takes it |
| **Table 51** `ai_transcriptions` | Domain D | Voice input runs on local Whisper and costs nothing external, so it can't be an `ai_generations` row priced in money, yet its use still has to be counted per tenant |

Domain membership, not the number, is what tells you where a table belongs.

### **A note on `UNIQUE` in this document**

`UNIQUE` here states the **business rule**, which is not always a `@unique` in `schema.prisma`. On a soft-deletable table it cannot be: `@unique` is database-wide and knows nothing about `deleted_at`, so it would block re-using a name or re-registering an address **forever**, over a row every read filters out. Where the rule is "unique among active rows", the schema therefore carries no `@unique` and the constraint is a **partial unique index** applied by the seeder ([ADR 0039](./decisions/0039-the-seeder-ddl-block-is-the-list.md)) plus the service-layer check §7.2 of [development-conventions.md](./development-conventions.md) requires. That section also records why `organizations.slug` takes a **full** `@unique` while `subscription_plans.name` takes a partial one — the deciding question is whether anything un-deletes the row.

So a row reading `UNIQUE *(among active rows)*` is enforced, just not by the column. Where:

| Column | Enforced by |
| :--- | :--- |
| `users.email` | `users_org_email_key` — `(organization_id, email) WHERE deleted_at IS NULL`, plus `users_super_admin_email_key` on `(email) WHERE organization_id IS NULL AND deleted_at IS NULL` |
| `departments.name` | `departments_org_name_key` — `(organization_id, name) WHERE deleted_at IS NULL` |
| `roles.name` | `@@unique([organization_id, name])` in schema, plus `roles_global_name_key` on `(name) WHERE organization_id IS NULL` |
| `documents.file_hash` | `documents_org_hash_key` — `(organization_id, file_hash) WHERE deleted_at IS NULL` |
| `subscription_plans.name` | `subscription_plans_name_key` — `(name) WHERE deleted_at IS NULL` |
| `user_invitations.email` | `user_invitations_pending_key` — `(organization_id, email) WHERE status = 'PENDING'` |

### **A note on array columns**

Eight columns are Postgres arrays. A Prisma scalar list **cannot be null**, so every one of them is `NOT NULL` and `{}` is the absent value — there is no third state, and a description that says "empty means not specified" is describing that, not a nullable column.

Three of them (`ai_generations.retrieved_chunk_ids`, `ai_generations.cited_chunk_ids`, `document_chunks.department_ids`) carry an explicit `@default([])` and are documented with a default. The other five do not, and are documented as **no column default**: through Prisma the behavior is identical, because the client sends `{}` for a list you omit on create. The difference is only visible to **raw SQL** — an `INSERT` that names neither the column nor a value fails the `NOT NULL` on those five and succeeds on the three. Worth knowing before hand-writing an insert or a seeder.

### **Domain A: Tenants, Identity & Access Control (RBAC)**

#### **Table 1: organizations**

*Top-level tenant entity representing the customer organization.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for the tenant. |
| **name** | VARCHAR(255) | NOT NULL | Legal name of the company (e.g., "Acme Corp"). Rejects **emoji only** — not non-Latin scripts. A tenant legitimately named in Japanese or Arabic must be representable; a tenant named with a pile-of-poo is a display problem in every surface that renders it. |
| **slug** | VARCHAR(100) | NOT NULL, UNIQUE, Indexed | URL-friendly identifier (e.g., `acme-corp`), matching `^[a-z0-9]+(-[a-z0-9]+)*$`. **Lowercased before the pattern runs, deliberately** — the service has always done `.trim().toLowerCase()` here, so `ACME-CORP` was accepted and canonicalized rather than refused; validating case-sensitively would turn a request that used to succeed into a 400. `acme corp` and `acme/corp` are refused, which nothing ever fixed. Appears in URLs, so a change is a rename with consequences: a collision answers **409**, never a silent suffix. |
| **domain** | VARCHAR(255) | UNIQUE, Nullable | Corporate email domain for auto-joining (e.g., acme.com). |
| **status** | ENUM | NOT NULL, **no database default** | Set to `PENDING_ONBOARDING` by every creation path in the application, never by the column — a tenant row with no status is a bug in the caller rather than a state the database will invent. Tenant lifecycle state: PENDING_ONBOARDING, ACTIVE, SUSPENDED_PAST_DUE, FROZEN. Controls tenant-wide access during payment failure or platform maintenance. |
| **max_agent_seats** | INT | NOT NULL, Default: 10 | Seat quota enforced when an Org Admin invites new support agents. |
| **max_storage_bytes** | BIGINT | NOT NULL, Default: 5368709120 (5GB) | Storage quota for documents uploaded for RAG ingestion. |
| **monthly_ai_token_budget** | BIGINT | NOT NULL, Default: 1000000 | Hard cap on AI spend per billing cycle. Denominated internally in **micros of currency**, not tokens — the name is kept for continuity (§1.14). Written by the Stripe entitlement webhook (§1.15), not by hand. |
| **max_document_bytes** | BIGINT | NOT NULL | The largest document this tenant's **plan** admits, denormalized onto the tenant for the reason `max_agent_seats` is: the enforcement paths read one row, and a join to `subscription_plans` on every presign would put the catalog in the hot path of the highest-volume route in the system. Distinct from `max_document_bytes_override` below — this is what the plan **grants**, that is what the tenant chose to **narrow** to. Readers take the `min()` of both and the platform ceiling, so neither can widen the other. |
| **max_attachment_bytes** | BIGINT | NOT NULL | The largest attachment this tenant's plan admits, denormalized for the same reason. **The ceiling above it is a transport bound, not a policy one**: `MAX_ATTACHMENT_BYTES` is 10 MB because the gRPC message limit binds there, with `MAX_AI_ATTACHMENT_BYTES` at 8 MB beneath it — so a plan has very little room to differentiate here, which is worth knowing before it reaches a pricing page. |
| **max_document_uploads** | INT | NOT NULL | The most documents this tenant's plan admits, bounded by `MAX_DOCUMENTS_PER_TENANT` at every enforcement point. The first cap on the **corpus** rather than on any single upload: `max_storage_bytes` bounds the bytes, this bounds the vector points behind retrieval. Counting a tenant's documents is `ingestion-service`'s job; this column is only the limit, and the two meet at the gateway, never inside auth. |
| **max_analytics_range_days** | INT | NOT NULL | How far back this tenant's plan lets analytics look, in days. **The one grant the admission rule does not cover**: every other limit is checked when something is *created*, so lowering it can only refuse the next thing. A lookback window has no creation event — it restricts a read over data that already exists, so narrowing it takes away history the tenant could see yesterday. Accepted deliberately rather than grandfathered, because a per-subscriber window would make a plan's stated grant not be what its subscribers have. |
| **billing_cycle_start** | TIMESTAMPTZ | NOT NULL, NOW() | Anchor date for resetting AI usage back to 0. **Follows Stripe's `current_period_start`** once billing is live (§1.15) — it is load-bearing beyond its own column, since the Redis quota key embeds its epoch. |
| **ai_model_tier** | VARCHAR(20) | NOT NULL, Default: 'FAST' | `FAST \| QUALITY`. The generation-model entitlement — the sellable AI tier. Resolved into concrete model names by the settings layer (§1.15), **never** compared to a model string at a call site. Written by the entitlement webhook. Does not apply to the embedding model, which is fixed for the life of the Qdrant collection (§1.14, Table 19). |
| **stripe_customer_id** | VARCHAR(255) | Nullable, UNIQUE | Stripe `Customer`. NULL before the tenant ever reaches checkout. |
| **stripe_subscription_id** | VARCHAR(255) | Nullable, UNIQUE | Stripe `Subscription`. Plan *definitions* live in Stripe and are deliberately not mirrored here — see §1.15. |
| **stripe_price_id** | VARCHAR(255) | Nullable | The subscription's current price, written by every `customer.subscription.*` event. Joined to `subscription_plan_prices` for the interval and amount. NULL with no subscription. |
| **current_period_end** | TIMESTAMPTZ | Nullable | When the current period ends: the renewal date, or the end date when `cancel_at_period_end`. Written by the same events. |
| **cancel_at_period_end** | BOOLEAN | NOT NULL, Default: false | Canceled in the portal, ending at `current_period_end`. Written by the same events. |
| **plan_id** | UUID | Nullable, FK ➔ subscription_plans.id | The catalog plan this workspace is on (Table 40). **NULL means "no plan; the entitlement columns above are authoritative"** — which is every tenant today, and stays true for any tenant that never subscribes. There is no backfill: a workspace acquires a plan by subscribing or by direct assignment, and until then behaves exactly as it does now. The same state the system is in when the Stripe API key is absent, where every tenant stays grandfathered. |
| **entitlements_pinned** | BOOLEAN | NOT NULL, Default: false | Whether a Stripe webhook may rewrite this workspace's entitlements. **Set when a Super Admin grants something off-catalog.** Without it the writer re-derives all five columns from the price on the next routine event — a renewal, a card update — and a negotiated seat count silently reverts. The monotonic guard cannot help: it compares Stripe's `created` timestamps and a manual edit has none. A **flag** rather than a parallel set of override columns, so "this tenant is off-catalog" is a state one query can list rather than something inferred by diffing columns against a plan. |
| **enforce_two_factor** | BOOLEAN | NOT NULL, Default: false | Forces 2FA setup for every user in the tenant during login. |
| **inbound_token** | VARCHAR(32) | UNIQUE, Nullable | The tenant's inbound-mail address token. The support address is `support+{inbound_token}@<domain>`, delivered by one catch-all route. **Not the slug** — a slug is guessable, which would make every tenant's inbound address derivable from any other and the tenant list enumerable. Not a secret (customers email it), but unguessable and rotatable. NULL disables inbound email for the tenant. |
| **max_document_bytes_override** | BIGINT | Nullable | The largest document this tenant will accept, at or below the platform ceiling. **A safety control, not a billing one**: an organization that knows its staff should never upload a 100 MB file sets 5 MB, so a mis-click or a compromised account cannot burn its storage grant. Every layer narrows and no layer widens — a value above `MAX_DOCUMENT_BYTES` would be a self-service entitlement grant, so the edge **refuses** it rather than clamping. **NULL means the tenant has configured nothing**, which is the normal state; the plan grants above are NOT NULL because a subscription always grants a value. |
| **max_attachment_bytes_override** | BIGINT | Nullable | The largest *attachment* this tenant will accept. Same rule and same NULL meaning as above. |
| **max_attachments_per_message_override** | INT | Nullable | How many attachments one message may carry, at or below the platform ceiling. Same rule and same NULL meaning. |
| **timezone** | VARCHAR(64) | Nullable | The tenant's **business** timezone, an IANA name. Distinct from `users.timezone`, which is a person's quiet hours; this one answers "when does this tenant's Monday start", and every daily analytics figure is bucketed by it. A tenant at UTC+7 would otherwise see each daily number split across two rows. NULL is treated as UTC. |
| **allowed_email_domains** | VARCHAR(255)[] | NOT NULL, **no column default** | Array of domains (e.g., {acme.com, acme.org}) validated during signup auto-join. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Timestamp when the organization was onboarded. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Timestamp when tenant settings were last modified. |
| **deleted_at** | TIMESTAMPTZ | Nullable, Indexed | Timestamp if tenant was soft-deleted/offboarded. |
| **deleted_by_id** | UUID | Nullable, FK ➔ users.id | System admin who soft-deleted/offboarded the organization. |

* **Quota Enforcement:** max_agent_seats, max_storage_bytes, and monthly_ai_token_budget are checked at the application layer before invite, upload, and LLM invocation respectively. AI spend is summed from **`ai_generations.estimated_cost_micros` (Table 29)** since billing_cycle_start — *not* from `ticket_messages`, which sees only chat answers and is blind to drafts, summaries, classifications, reformulations and embeddings (§1.8, §1.14).
* **These five columns are entitlements, and Stripe writes them.** `max_agent_seats`, `max_storage_bytes`, `monthly_ai_token_budget`, `ai_model_tier` and `billing_cycle_start` are *what a plan grants*; which plan the tenant holds is Stripe's business, not a column here (§1.15).

#### **Table 2: departments**

*Internal operational sub-units within an organization.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for the department. |
| **organization_id** | UUID | NOT NULL, FK ➔ organizations.id | Tenant isolation boundary. |
| **name** | VARCHAR(100) | NOT NULL, **UNIQUE** *(per tenant, among active rows)* | Department title (e.g., "IT Support", "HR", "Billing"). |
| **description** | TEXT | Nullable | Brief explanation of department responsibilities. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Creation timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Modification timestamp. |
| **deleted_at** | TIMESTAMPTZ | Nullable | Soft-delete timestamp. |
| **deleted_by_id** | UUID | Nullable, FK ➔ users.id | Admin or manager who soft-deleted this department. |

#### **Table 3: users**

*Central identity entity for end-users, agents, and system admins.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for the user account. |
| **organization_id** | UUID | Nullable, FK ➔ organizations.id | The enterprise organization the user belongs to. NULL identifies a SaaS Provider Super Admin operating across tenants. |
| **is_super_admin** | BOOLEAN | NOT NULL, Default: false | Explicit platform-level privilege flag. Must be paired with a NULL organization_id. |
| **email** | VARCHAR(255) | NOT NULL, **UNIQUE** *(per tenant, among active rows)*, Indexed | User login address, stored lower-cased. **Unique per tenant, not globally** — the same person may legitimately hold accounts in several tenants (a contractor serving two clients). See §1.10. |
| **is_email_verified** | BOOLEAN | NOT NULL, false | True if user verified email ownership via magic link/OTP. |
| **password_hash** | VARCHAR(255) | Nullable | Argon2/Bcrypt hash. Null if user authenticated via OAuth2. |
| **full_name** | VARCHAR(150) | NOT NULL | User's full display name (e.g., "John Doe"). |
| **avatar_url** | TEXT | Nullable | An **internal Firebase Storage object path** (`organizations/{orgId}/avatars/{userId}/{uuid}.{ext}`), not a URL — despite the column name, kept for historical continuity with earlier drafts of this spec. `storage-service` resolves it to a fresh short-lived signed URL at read time; see [ADR 0024](./decisions/0024-one-upload-mechanism.md). |
| **phone_number** | VARCHAR(30) | Nullable | Contact number for SMS alerts or 2FA. |
| **is_phone_verified** | BOOLEAN | NOT NULL, false | True if phone number was verified via SMS code. |
| **dob** | DATE | Nullable | Date of birth (optional profile/HR metric). |
| **gender** | VARCHAR(20) | Nullable | `UNSPECIFIED \| MALE \| FEMALE \| OTHER`. Optional profile field. |
| **is_two_factor_enabled** | BOOLEAN | NOT NULL, false | True if TOTP/Authenticator app is enabled for login. |
| **two_factor_secret** | VARCHAR(255) | Nullable | Encrypted TOTP secret key. |
| **locked_until** | TIMESTAMPTZ | Nullable | When a temporary lock lapses. NULL means the lock is INDEFINITE. **`is_locked` remains authoritative** — this column answers only "when should it stop", which is why adding it touched three call sites rather than 22. A CHECK makes `locked_until` without `is_locked` unrepresentable (ADR 0027). |
| **is_locked** | BOOLEAN | NOT NULL, false | True if account is suspended due to security violations. |
| **quiet_hours_start** | VARCHAR(5) | Nullable | Quiet hours, as `"HH:mm"`. **Global per user, not per notification type** — "do not disturb me between 22:00 and 07:00" is a fact about the person, and per-type quiet hours would be a setting nobody could reason about. Read by notification-service on the same gRPC call that resolves recipients. |
| **quiet_hours_end** | VARCHAR(5) | Nullable | The other end of the window. Interpreted in `users.timezone`. |
| **timezone** | VARCHAR(64) | Nullable | An IANA name (`Asia/Ho_Chi_Minh`), used to interpret quiet hours. NULL is treated as UTC — wrong for the user but deterministic, unlike the server's own zone, which changes when the service is redeployed. |
| **last_login_at** | TIMESTAMPTZ | Nullable | Timestamp of user's most recent successful authentication. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Account creation timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Profile update timestamp. |
| **deleted_at** | TIMESTAMPTZ | Nullable | Soft-delete timestamp (account deactivation). |
| **deleted_by_id** | UUID | Nullable, FK ➔ users.id | Admin who deactivated this account. |

* **Super Admin Invariant:** Enforced via CHECK constraint `(organization_id IS NULL) = (is_super_admin = true)`. A tenant user must always carry an organization_id; a platform Super Admin must never carry one. This prevents an orphaned user record from being silently treated as cross-tenant.
* **Email Uniqueness (two partial indexes, §1.10):** Postgres does not treat NULLs as equal, so tenant users and Super Admins need separate guards — the same split already used by `roles` (Table 5).

  ```sql
  -- Tenant users: one account per address per tenant.
  CREATE UNIQUE INDEX users_org_email_key ON users (organization_id, email)
    WHERE deleted_at IS NULL;

  -- Platform Super Admins (organization_id IS NULL): one account per address.
  CREATE UNIQUE INDEX users_super_admin_email_key ON users (email)
    WHERE organization_id IS NULL AND deleted_at IS NULL;
  ```

* **Deactivation Frees the Address:** Both indexes are filtered on `deleted_at IS NULL`. Soft-deleting a departing employee releases their address for re-use, so a returning employee — or a new hire inheriting a shared mailbox like `support@acme.com` — can be re-invited without a hard delete. Without the filter the address stays permanently locked by a row the application already treats as gone.
* **Case Normalization:** `email` is lower-cased by the application before every write and lookup. Without it, `John@acme.com` and `john@acme.com` are distinct index entries and the same human receives two accounts in one tenant.

#### **Table 4: user_departments (Junction Table)**

*Maps users to one or multiple departments within an organization (Many-to-Many).*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **user_id** | UUID | Primary Key, FK ➔ users.id, On Delete CASCADE | User entity being assigned to a department. |
| **department_id** | UUID | Primary Key, FK ➔ departments.id, On Delete CASCADE | Department assigned to the user. |
| **is_primary** | BOOLEAN | NOT NULL, Default: false | Marks whether this is the user's primary department. |
| **assigned_by_id** | UUID | Nullable, FK ➔ users.id | Admin or manager who performed the assignment. |
| **assigned_at** | TIMESTAMPTZ | NOT NULL, NOW() | Timestamp when user was assigned to the department. |

* **Composite Primary Key:** (user_id, department_id)
* **Primary Department Constraint:** Enforced via Partial Unique Index on (user_id) WHERE is_primary = true (ensuring at most one primary department record per user).

#### **Table 5: roles**

*System and tenant-level custom roles for access control.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for the role. |
| **organization_id** | UUID | Nullable, FK ➔ organizations.id | NULL = global system role shipped with the platform (Default Admin, Default Agent, Default Viewer). A UUID = custom role owned by that tenant. |
| **name** | VARCHAR(100) | NOT NULL, **UNIQUE** *(per tenant; and among global roles)* | Role title (e.g., "Admin", "Tier 2 Agent", "Viewer"). |
| **description** | TEXT | Nullable | Human-readable explanation of the role's purpose, surfaced in the admin UI. |
| **is_system_role** | BOOLEAN | NOT NULL, Default: false | True for built-in roles. Protects them from deletion or mutation by tenant admins. |
| **user_assigned** | INT | NOT NULL, Default: 0 | Count of active users attached to this role. |
| **created_by_id** | UUID | NOT NULL, FK ➔ users.id | Admin user who created the role. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Timestamp when the role was created. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Timestamp when role configuration was last updated. |

* **Composite Unique Constraint:** (organization_id, name) replaces the former global UNIQUE(name), so two tenants can each define a role named "Tier 2 Lead" without collision.
* **Note on NULL semantics:** PostgreSQL does not treat NULLs as equal in a unique index, so global system roles are additionally guarded by a Partial Unique Index on (name) WHERE organization_id IS NULL.

#### **Table 6: permissions**

*Atomic capabilities and feature authorization rules.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for the permission. |
| **name** | VARCHAR(100) | NOT NULL, UNIQUE | Human-readable title (e.g., "Delete User Accounts"). |
| **code** | VARCHAR(100) | NOT NULL, UNIQUE, Indexed | Dot-notation string using target.action format (e.g., user.delete, ticket.escalate). |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Registration timestamp. |

#### **Table 7: user_roles (Junction Table)**

*Maps users to their assigned roles (many-to-many).*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **user_id** | UUID | NOT NULL, FK ➔ users.id, ON DELETE CASCADE | User entity being assigned a role. |
| **role_id** | UUID | NOT NULL, FK ➔ roles.id, ON DELETE CASCADE | Role assigned to the user. |

* **Primary key:** composite `(user_id, role_id)` — one row per pair.
* **Indexes:** `(role_id)` for the reverse read, "who holds this role".
* **Denormalized counter:** `roles.user_assigned` tracks membership size and **must** be maintained in the same transaction as every insert/delete here (see Table 5).

#### **Table 8: role_permissions (Junction Table)**

*Maps permissions to roles to establish role-based access control (many-to-many).*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **role_id** | UUID | NOT NULL, FK ➔ roles.id, ON DELETE CASCADE | Target role. |
| **permission_id** | UUID | NOT NULL, FK ➔ permissions.id, ON DELETE CASCADE | Permission capability linked to the role. |

* **Primary key:** composite `(role_id, permission_id)`.
* **Indexes:** `(permission_id)` for the reverse read, "which roles grant this".
* The row exists to be joined, not to be authoritative — the permission *list* is a compile-time artifact and this table is what it points at. See [ADR 0038](./decisions/0038-permissions-are-a-compile-time-artifact.md).

##### **A note on how Tables 7–8 are generated**

**This document is always explicit; `schema.prisma` is not, and the difference is deliberate.** This is the layer people *read* — it exists to visualize the model, and a junction is a table, so it is specified as one with named columns. A reader should not have to know which ORM feature produced a table before they can understand it.

The schema optimizes for something else. Tables 7–8 are declared there as Prisma **implicit** m-n relations, which is the more robust choice where a junction carries no payload: Prisma owns the join table, so the two foreign keys, their cascades and the pair uniqueness cannot drift apart, and there is no hand-written model to keep in step. The cost is only in naming — the physical table is `_user_roles` / `_role_permissions` and its columns are `A` and `B`.

**That naming is an implementation detail, not the specification.** Anything reading these tables through Prisma uses the relation and never sees those names; only raw SQL needs them. Table 4 (`user_departments`) and Table 18 (`department_documents`) are explicit models instead — not because explicit is better, but because they carry payload columns (`is_primary`) that an implicit relation cannot hold.

##### **Why Tables 7–8 have no `assigned_by_id` / `assigned_at`**

Earlier revisions of this document specified both columns on both tables. The schema does not have them, and that is deliberate rather than pending:

* **The provenance is not lost — it moved.** "Who granted this role, and when" is an `audit_logs` row (Table 22) with `action = USER_ROLES_UPDATED`, the actor in `user_id`, the target and a `{ before, after }` diff in `metadata`, and `created_at` as the timestamp. Grant and revoke are distinguishable from that diff, which is why there is no separate `ROLE_ASSIGNED`/`ROLE_REVOKED` pair. That is a *better* home for it: the audit trail is immutable and append-only, whereas a junction column is silently overwritten when a role is removed and re-granted, losing the earlier grant entirely.
* **Consequence to respect:** because the join row carries no timestamp, questions like *"show every role granted last Tuesday"* must be answered from `audit_logs`, never by querying the junction. Any endpoint that promises grant provenance reads Domain D.

**If a future requirement genuinely needs per-row payload here** (grant expiry, "temporary elevation until X"), add the columns at that point — do not add them back to this spec speculatively.

#### **Table 9: device_sessions**

*Manages active user sessions and rotating refresh tokens. Device trust is Table 47.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique session identifier. |
| **user_id** | UUID | NOT NULL, FK ➔ users.id, On Delete CASCADE, Indexed | User who owns this session. |
| **refresh_token_hash** | VARCHAR(64) | NOT NULL, UNIQUE, Indexed | **SHA-256 hex** of the opaque refresh token — deliberately not bcrypt (see §1.5). Rotated on every refresh. |
| **family_id** | UUID | NOT NULL, gen_random_uuid(), Indexed | Constant across every rotation in one login lineage. Revoking a stolen token revokes the whole family. |
| **rotated_at** | TIMESTAMPTZ | Nullable | Set when this token is exchanged for a successor. A non-NULL value marks the row *spent* — the row is retained (not deleted) so replay of the spent token is detectable. |
| **successor_id** | UUID | Nullable, logical reference ➔ device_sessions.id (no constraint) | Set on a rotated row: the session its rotation created. Not a foreign key: the rotation writes this id on the old row before it inserts the successor, and a successor deleted later (sign-out, the sweep) leaves the id behind. |
| **successor_sealed** | BYTEA | Nullable | The successor's refresh token, sealed with AES-256-GCM under a key derived (HKDF-SHA256) from this row's token, so only that token presented again can open it. Kept for the ten-second re-answer window: cleared when the successor is used, and by the sweep after the window. |
| **trusted_device_id** | UUID | Nullable, FK ➔ trusted_devices.id, On Delete SET NULL, Indexed | The remembered device this session was signed in from, or remembered on. Carried across rotations. A link, never the trust itself: removing the session from the sessions list, or a replayed token, ends that device's trust through it. |
| **device_name** | VARCHAR(100) | Nullable | Human-readable client (e.g., "Chrome on macOS"). |
| **ip_address** | VARCHAR(45) | NOT NULL | Client IP address at login (IPv4 or IPv6). |
| **user_agent** | TEXT | NOT NULL | Browser header string used for device fingerprinting. |
| **expires_at** | TIMESTAMPTZ | NOT NULL, Indexed | Expiration of this refresh token. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Session establishment timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Last active activity timestamp. |

* **Live-Session Predicate:** `rotated_at IS NULL AND expires_at > NOW()`. A row with `rotated_at` set is history, not an active session — session-listing endpoints must filter on it or the UI will show one "device" per refresh performed.
* **Indexes:** `(user_id)` for session listings, `(family_id)` for family-wide revocation, `(expires_at)` for the pruning job, `(trusted_device_id)` for finding a device's sessions.
* **Retention:** Spent rows are pruned by a scheduled job only once `expires_at` has passed, since replay detection needs them until then.

#### **Table 47: trusted_devices**

*"Remember this device": a browser that skips the two-step code at sign-in until `trusted_until`.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique trusted-device identifier. |
| **user_id** | UUID | NOT NULL, FK ➔ users.id, On Delete CASCADE, Indexed | The account the trust belongs to. Trust never crosses accounts: the sign-in lookup matches this user **and** the token. |
| **token_hash** | VARCHAR(64) | NOT NULL, UNIQUE | **SHA-256 hex** of the secret in the device's HttpOnly cookie (see §1.5). |
| **device_name** | VARCHAR(100) | Nullable | Human-readable client, copied from the session it was granted on. |
| **trusted_until** | TIMESTAMPTZ | NOT NULL, Indexed | When the trust lapses: 30 days from the grant, never extended by use. |
| **last_used_at** | TIMESTAMPTZ | Nullable | The last sign-in that skipped the code on it. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the trust was granted. |

* **Granted only** after a passed two-step challenge with the box checked, never as a side effect of signing in.
* **Kept by:** signing out of one device, and a refresh. Signing in to a second account on the same browser keeps the first account's trust: its token stays in the cookie's list.
* **Ended by deleting the row:** signing out of all devices; a password change (every device except the current one); a password reset; two-step turned off, or an admin's two-step reset; removing one of the device's sessions from the sessions list; "forget this device" or "forget all"; a replayed refresh token of one of its sessions; the account being locked or deleted; and `trusted_until` passing (the nightly prune).

#### **Table 10: two_factor_backup_codes**

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique ID for this backup code. |
| **user_id** | UUID | NOT NULL, FK ➔ users.id, On Delete CASCADE | User who owns this backup code. |
| **code_hash** | VARCHAR(255) | NOT NULL | Salted scrypt hash of the normalized backup code (§1.5). Verification compares across the user's unused, unexpired rows; nothing is looked up by hash. |
| **is_used** | BOOLEAN | NOT NULL, false | Tracks if the code has been consumed for login. |
| **expires_at** | TIMESTAMPTZ | NOT NULL | BACKUP_CODE_TTL_DAYS after creation. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Timestamp of code generation. |

#### **Table 11: otps**

*Single-use numeric codes for email and phone ownership verification.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for this OTP challenge. |
| **user_id** | UUID | NOT NULL, FK ➔ users.id, On Delete CASCADE | User the code was issued to. |
| **purpose** | ENUM | NOT NULL | Channel being verified: EMAIL_VERIFICATION, PHONE_VERIFICATION. |
| **target** | VARCHAR(255) | NOT NULL | The specific email address or phone number receiving the code. Binds the code to one destination so it cannot be replayed against a different address (see §1.9). |
| **code_hash** | VARCHAR(255) | NOT NULL | Salted scrypt hash of the 6-digit code (§1.5). The plaintext is never persisted. |
| **attempts_count** | INT | NOT NULL, Default: 0 | Failed verification attempts against this code. |
| **max_attempts** | INT | NOT NULL, Default: 5 | Brute-force ceiling. When attempts_count reaches this value the application sets is_used = true, burning the code. |
| **is_used** | BOOLEAN | NOT NULL, Default: false | True once consumed successfully **or** exhausted via max_attempts. |
| **expires_at** | TIMESTAMPTZ | NOT NULL, Indexed | Expiry (recommended 10 minutes for email, 5 for SMS). |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Code generation timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Last attempt/consumption timestamp. |

* **Validity Predicate:** A code is redeemable only when `is_used = false AND expires_at > NOW() AND attempts_count < max_attempts`.
* **Indexes:** `(user_id, purpose)` for "latest outstanding code" lookups; `(expires_at)` for the pruning job.
* **Request Throttling:** Re-issuing a code invalidates the user's prior outstanding codes for the same purpose. Resend requests are additionally rate-limited at the gateway (Redis) to stop SMS-pumping abuse.
* **On Success:** EMAIL_VERIFICATION sets users.is_email_verified = true; PHONE_VERIFICATION writes target into users.phone_number and sets is_phone_verified = true.

#### **Table 12: password_reset_tokens**

*High-entropy single-use tokens backing the forgot-password link flow.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for this reset request. |
| **user_id** | UUID | NOT NULL, FK ➔ users.id, On Delete CASCADE, Indexed | User who requested the password reset. |
| **token_hash** | VARCHAR(64) | NOT NULL, UNIQUE, Indexed | **SHA-256 hex** of the opaque token embedded in the emailed reset URL, for the same by-value-lookup reason as device_sessions.refresh_token_hash (§1.5). The raw token exists only in the email. |
| **ip_address** | VARCHAR(45) | Nullable | IP address the reset request originated from (IPv4 or IPv6). |
| **user_agent** | TEXT | Nullable | Client browser/device that requested the reset. |
| **is_used** | BOOLEAN | NOT NULL, Default: false | True once the token has been redeemed. |
| **expires_at** | TIMESTAMPTZ | NOT NULL, Indexed | Expiry (recommended 1 hour). |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Request timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Redemption timestamp. |

* **Validity Predicate:** `is_used = false AND expires_at > NOW()`. No attempt counter is needed — the token is long and random, so guessing is infeasible.
* **No Enumeration:** `POST /auth/password/forgot` always responds 202 whether or not the email exists; a row is only created when it does.
* **On Success:** password_hash is replaced, is_used is set, every other outstanding token for that user is invalidated, and **all device_sessions and trusted_devices rows for the user are deleted** so a stolen session cannot survive the reset.
* **Provenance Disclosure:** ip_address and user_agent are rendered in the reset email so an unexpected request is recognizable as an attack, and are copied into the PASSWORD_RESET_REQUESTED audit_logs entry.

#### **Table 28: user_invitations**

*Tokenized offers of tenant membership with roles and departments pre-assigned.*

Conceptually a sibling of Tables 11–12 (§1.9) — a hashed, expiring, single-use secret delivered out-of-band. It differs in one decisive way: the recipient **has no account yet**, so the row is keyed to an `organization_id` and an address rather than to a `user_id`.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique identifier for this invitation. |
| **organization_id** | UUID | NOT NULL, FK ➔ organizations.id, On Delete CASCADE, Indexed | Tenant the invitation grants membership in. |
| **email** | VARCHAR(255) | NOT NULL, **UNIQUE** *(per tenant, among PENDING rows)* | Address the invitation was sent to, stored lower-cased. Becomes `users.email` on acceptance. |
| **token_hash** | VARCHAR(64) | NOT NULL, UNIQUE, Indexed | **SHA-256 hex** of a 32-byte URL-safe token embedded in the emailed link. Same by-value-lookup rationale as `password_reset_tokens.token_hash` (§1.9); the raw token exists only in the email. |
| **status** | ENUM | NOT NULL, Default: 'PENDING' | `PENDING`, `ACCEPTED`, `REVOKED`, `EXPIRED`. A deliberate departure from the `is_used` boolean of Tables 11–12: an invitation has four terminal states an admin must be able to tell apart, and "never accepted" is a real onboarding-funnel metric. |
| **role_ids** | UUID[] | NOT NULL, **no column default** | Roles to grant on acceptance. Validated at redemption, not by FK — see the Proposal vs. Fact note below. |
| **department_ids** | UUID[] | NOT NULL, **no column default** | Departments to join on acceptance. |
| **primary_department_id** | UUID | Nullable | Which membership receives `is_primary = true`, satisfying the partial unique index on user_departments (Table 4). Must appear in department_ids. |
| **invited_by_id** | UUID | Nullable, FK ➔ users.id, On Delete SET NULL | Admin who issued the invitation. Rendered in the public preview ("Jane Doe invited you to Acme Corp") — the single strongest signal that the email is not phishing. NULL when issued by a Super Admin during tenant onboarding. |
| **batch_id** | UUID | Nullable, Indexed | Groups invitations created by one bulk call, so the UI can report "Import 2026-07-30: 47 sent, 31 accepted, 16 pending". |
| **resent_count** | INT | NOT NULL, Default: 0 | Number of times the invitation has been re-sent. Drives rate limiting and is surfaced in the admin list. |
| **last_sent_at** | TIMESTAMPTZ | NOT NULL, NOW() | Timestamp of the most recent send, for resend throttling. |
| **accepted_user_id** | UUID | Nullable, FK ➔ users.id, On Delete SET NULL | The account created by redemption. Closes the audit loop from invitation to user. |
| **accepted_at** | TIMESTAMPTZ | Nullable | Redemption timestamp. |
| **revoked_by_id** | UUID | Nullable, FK ➔ users.id, On Delete SET NULL | Admin who revoked a pending invitation. |
| **revoked_at** | TIMESTAMPTZ | Nullable | Revocation timestamp. |
| **expires_at** | TIMESTAMPTZ | NOT NULL, Indexed | Expiry (recommended 7 days). Short by design — an outstanding invitation reserves a seat. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Issue timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Last state change. |

* **Validity Predicate:** `status = 'PENDING' AND expires_at > NOW()`.
* **One Outstanding Invitation Per Address Per Tenant:** partial unique index, mirroring the `users` pattern in §1.10 — two admins must not be able to invite the same person twice.

  ```sql
  CREATE UNIQUE INDEX user_invitations_pending_key
    ON user_invitations (organization_id, email) WHERE status = 'PENDING';
  ```

* **Indexes:** `(organization_id, status)` for the admin list view; `(token_hash)` for redemption; `(expires_at)` for the pruning job; `(batch_id)` for bulk-import reporting.
* **Proposal vs. Fact (why arrays, not junction tables):** `user_roles` and `user_departments` record what *is* true and need referential integrity. An invitation records what an admin *intends* to grant — a proposal with a seven-day life. Redemption must re-validate regardless (a role may have been deleted, a department soft-deleted, the tenant moved to FROZEN), so FK enforcement buys little against the cost of two more junction tables. Any id that no longer resolves at acceptance is skipped and reported, never fatal.
* **Seat Reservation:** a PENDING invitation counts against `organizations.max_agent_seats` alongside active agents (§1.8). Expiry is what releases the reservation, which is why the window is short.
* **Resend Rotates the Token:** re-sending issues a fresh token and invalidates the previous one — the same rotation discipline as `password_reset_tokens`. `resent_count` increments and `last_sent_at` is stamped; the gateway rate-limits by invitation id in Redis so the endpoint cannot be turned into an email bomb.
* **Pruning Transitions, Never Deletes:** the scheduled job that prunes `otps` and `password_reset_tokens` instead flips expired invitations `PENDING → EXPIRED`. The rows are retained because "16 of 47 invitees never accepted" is an onboarding metric, not garbage. Rows are removed only with their tenant, via CASCADE.
* **On Success:** a `users` row is created with `is_email_verified = true` — delivery to the address is the same proof of ownership an `otps` challenge provides (§1.9), so requiring a second verification would be theater. `user_roles` and `user_departments` are written from the validated arrays, `accepted_user_id` is linked, and the token is spent.

#### **Table 40: subscription_plans**

*A sellable plan: what it **grants**, joined to Stripe by an opaque id.*

**Keyed on Stripe *Product*, not Price.** Stripe's model is one Product per plan with multiple Prices only for billing variants — monthly versus annual, or currencies — because Checkout and invoices render the **Product** name on every line item, so tiers sharing a Product are indistinguishable on a customer's receipt. Keying this table by price id would make "Pro monthly" and "Pro annual" two rows carrying duplicated entitlements that drift.

**A price's amount is stored beside its id** (`unit_amount`, `currency`), written by the plans seed. This doesn't create a second source of truth: **a Stripe price's amount can't be changed.** A new amount is a new price, with a new id, which the seed writes as a new row. So the amount keyed by price id can't drift.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique plan identifier. |
| **name** | VARCHAR(100) | NOT NULL, **UNIQUE** *(among active rows)* | Display name — "Free", "Pro", "Enterprise". **Unique by business rule, not by `@unique`**: the table is soft-deletable, so uniqueness is a partial index `WHERE deleted_at IS NULL` (`subscription_plans_name_key`) plus the service-layer check §7.2 requires. A retired plan is **never un-retired**, so reuse is wanted — a full `@unique` would block ever creating another plan called "Pro", permanently, over a row every read filters out. The opposite conclusion from `organizations.slug`, and the deciding question is whether the row comes back. |
| **stripe_product_id** | VARCHAR(255) | Nullable, UNIQUE | The Stripe Product. NULL for a plan **assigned rather than sold** — the negotiated agreement, invisible to self-service and legal on purpose. |
| **max_agent_seats** | INT | NOT NULL | Seats this plan grants. |
| **max_storage_bytes** | BIGINT | NOT NULL | Storage this plan grants. |
| **monthly_ai_token_budget** | BIGINT | NOT NULL | AI budget per cycle this plan grants. |
| **ai_model_tier** | VARCHAR(20) | NOT NULL | `FAST \| QUALITY`. A string, not a Prisma enum — [ADR 0001](./decisions/0001-no-prisma-enums.md). |
| **max_document_bytes** | BIGINT | NOT NULL | The largest document this plan admits. **NOT NULL like every other grant: a plan states every limit it grants, with no blanks.** A plan that does not differentiate on file size states the platform ceiling explicitly — a decision recorded rather than inferred, and a CRUD form of six required fields rather than four plus two whose emptiness carries meaning. **A plan can only narrow**: `MAX_DOCUMENT_BYTES` protects the parser and is not sellable, so this is an argument to `min()` and never a replacement for it — selling a larger file than the platform admits is not expressible, which is correct. **The cost of NOT NULL is paid at apply time**: raising `MAX_DOCUMENT_BYTES` leaves every tenant gated at whatever their plan row says, top tier included, with no error anywhere, so moving the constant is a catalog edit plus an apply — not a code change on its own. |
| **max_attachment_bytes** | BIGINT | NOT NULL | The largest attachment this plan admits — same NOT NULL rule, same narrow-only composition, same staleness cost. **Almost no room to differentiate**, worth knowing before pricing on it: `MAX_ATTACHMENT_BYTES` is 10 MB because the gRPC message limit binds there, so creating headroom means moving a transport limit rather than a policy one. A 2/5/10 MB ladder is expressible; it is just a narrow one. |
| **max_document_uploads** | INT | NOT NULL | The most documents this plan admits, bounded by `MAX_DOCUMENTS_PER_TENANT`. |
| **max_analytics_range_days** | INT | NOT NULL | How far back this plan lets analytics look. **The only grant whose narrowing is retroactive**, so the only one a plan edit can take something away with. `applyPlan` reports no over-limit subset for it — there is none, because lowering it affects every subscriber equally and at once, which is why `PLAN_LIMIT_DIMENSIONS` does not list it. |
| **is_active** | BOOLEAN | NOT NULL, Default: true | Whether the plan is currently sellable. Distinct from soft delete: an inactive plan still grants its subscribers. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | — |
| **updated_at** | TIMESTAMPTZ | NOT NULL, auto-updated | — |
| **deleted_at** | TIMESTAMPTZ | Nullable | Soft delete (§1.6). |
| **deleted_by_id** | UUID | Nullable, FK ➔ users.id, **ON DELETE RESTRICT** | **Who retired the plan.** Retiring a plan is a catalog decision with a blast radius, and the Super Admin who made it stays resolvable for as long as the row does rather than the decision going anonymous. `Restrict` is what enforces that: the deleter's own user row cannot be hard-deleted out from under it. |

* **Partial unique index:** `UNIQUE (name) WHERE deleted_at IS NULL` — see the `name` row and §7.2 of [development-conventions.md](./development-conventions.md).

#### **Table 41: subscription_plan_prices**

*One Stripe Price, and the plan it grants.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique row identifier. |
| **plan_id** | UUID | NOT NULL, FK ➔ subscription_plans.id, Indexed | The plan this price sells. |
| **stripe_price_id** | VARCHAR(255) | NOT NULL, **UNIQUE** | The lookup the webhook performs. UNIQUE because one price belongs to exactly one plan — **and because the uniqueness is what makes an unmapped price a `FAILED` event rather than an ambiguous one.** |
| **interval** | VARCHAR(20) | NOT NULL | `month \| year`. **Display and ordering only — never an entitlement input.** Lowercase because it is **Stripe's literal, stored as it arrives**: §7.3's *"values are SCREAMING_SNAKE_CASE, with no exceptions"* is about values this repo *defines*, and upper-casing a foreign literal breaks the comparison the moment anything matches it against a webhook payload. Stripe's vocabulary is also wider than these two, so this is not an enum of ours waiting to be written. |
| **unit_amount** | INTEGER | Nullable | The price in the currency's smallest unit, written by the plans seed. Safe to store: a Stripe price's amount can't change. |
| **currency** | VARCHAR(3) | Nullable | ISO 4217, lowercase as Stripe writes it. |

### **Domain B: Support Tickets & Real-Time Messaging**

#### **Table 13: tickets**

*Core entity tracking customer or employee support inquiries.*

> Lives in `postgres_ticket`. Every "FK ➔ users.id" / "FK ➔ departments.id" below (and on Tables 14, 26) is logical, not a database constraint — see §1.13.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Internal unique database key. |
| **ticket_number** | BIGINT | NOT NULL, UNIQUE, Autoincrement | Human-friendly ticket number (e.g., #1042). |
| **organization_id** | UUID | NOT NULL, FK ➔ organizations.id | Tenant isolation key. |
| **author_id** | UUID | NOT NULL, FK ➔ users.id | End-user who created the ticket. |
| **raised_by_id** | UUID | Nullable, FK ➔ users.id | Who called create: the author, or an agent raising the ticket on their behalf. The author may delete the opening's files inside the edit window only when the two are equal; NULL (rows from before the column) counts as not equal. |
| **source** | ENUM | NOT NULL, Default: 'WEB' | Ticket origin channel: `WEB` (form submission), `CHAT` (escalated from chat), `EMAIL` (inbound email), `API` (third-party integration). Enables deflection analytics by channel. |
| **title** | VARCHAR(255) | NOT NULL | Brief subject line summarizing the issue. |
| **description** | TEXT | NOT NULL | Detailed problem statement supplied by the user. Its files are `message_attachments` rows with this ticket's `ticket_id` ([ADR 0050](./decisions/0050-a-tickets-opening-carries-its-own-files.md)). |
| **opening_answer_requested_at** | TIMESTAMPTZ | Nullable | Set by a conditional update when the opening question's answer is first asked for (`AnswerOpening`), so a retried ask never starts a second generation. |
| **opening_excluded_from_ai_context** | BOOLEAN | NOT NULL, Default: false | Set when an AI answer is refused with no user message to mark; the opening's files then reach no prompt ([ADR 0030](./decisions/0030-refused-turns-exclude-their-attachments.md)). |
| **status** | ENUM | NOT NULL, Default: 'NEW' | Options: NEW, OPEN, PENDING_AGENT, ESCALATED, RESOLVED, CLOSED. |
| **priority** | ENUM | NOT NULL, Default: 'MEDIUM' | Urgency rating: LOW, MEDIUM, HIGH, URGENT. |
| **current_assignee_id** | UUID | Nullable, FK ➔ users.id, Indexed | Currently assigned agent (denormalized from latest `ticket_assignments` row where `is_current=true` for fast lookup). |
| **current_department_id** | UUID | Nullable, FK ➔ departments.id, Indexed | Department of current assignee (denormalized from latest `ticket_assignments` for fast department-based filtering). This is the effective "category" of the ticket. |
| **escalated_at** | TIMESTAMPTZ | Nullable | Timestamp when issue moved from AI (Tier 1) to Human Agent (Tier 2). |
| **resolved_at** | TIMESTAMPTZ | Nullable | Timestamp when issue was marked resolved. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW(), Indexed | Ticket submission timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Last message or status modification timestamp. |
| **deleted_at** | TIMESTAMPTZ | Nullable | Soft-delete timestamp. |
| **deleted_by_id** | UUID | Nullable, FK ➔ users.id | User or Agent who soft-deleted this ticket. |

#### **Table 14: ticket_messages**

*Unified log storing all messages (User, AI Assistant, Human Agents).*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique message ID. |
| **ticket_id** | UUID | NOT NULL, FK ➔ tickets.id, Indexed | Foreign key linking message to parent ticket thread. |
| **sender_id** | UUID | Nullable, FK ➔ users.id | Author of message. Null if sent automatically by System/AI. |
| **content** | TEXT | NOT NULL | Text body of the message (Markdown supported). |
| **is_ai_generated** | BOOLEAN | NOT NULL, Default: false | True if generated by the RAG service / LLM. |
| **is_internal_note** | BOOLEAN | NOT NULL, Default: false | True if message is a private note visible ONLY to agents. |
| **model_name** | VARCHAR(100) | Nullable | Explicit model string if AI-generated (e.g., gemini-1.5-pro). |
| **prompt_tokens** | INT | Nullable | Input tokens reported by the AI provider. Populated only when is_ai_generated = true. |
| **completion_tokens** | INT | Nullable | Output tokens reported by the AI provider. Populated only when is_ai_generated = true. |
| **answer_asked_at** | TIMESTAMPTZ | Nullable | When this message asked the assistant: set for a REST reply that asks, when the gateway says it will stream the answer (`CreateMessage.answer_streams`), and when the question is asked again. Cleared by Stop (`StopAnswer`, the sender only) and by a hand-over. **It is how a lost answer is found:** `answer-handover` runs every minute and hands to a person any question asked 5 minutes to 24 hours ago with no assistant answer and no agent reply, on a ticket no person has yet. A partial index covers the rows where it is set. |
| **excluded_from_ai_context** | BOOLEAN | NOT NULL, Default: false | Set when this message was REFUSED as prompt injection. **A filter, not a label** — the transcript builders drop these rows, so a refused question cannot reach a later reformulation. Instructing a model to ignore an injection already in its context is the reliance Layer A exists because you cannot make. |
| **answer_status** | VARCHAR(30) | Nullable | `DOC_ANSWER \| DOC_MISSING \| GREETING \| AT_CAP \| REFUSED` for an AI message; NULL for a human one. **For reading a thread, not for analytics** — an agent scrolling a conversation must be able to tell a refusal from an escalation from a real answer. The knowledge-gap question is a ledger query, not this column. |
| **citations** | JSONB | Nullable | What an AI answer cited — an array of objects with **exactly five keys**, whichever path wrote the row: `chunkId`, `documentId`, `documentTitle`, `pageNumber` (null for a format with no pages) and `vectorPointId`. Written by both AI-answer paths — the streamed chat answer and the auto-reply — so citations survive a reload instead of living only in the `ai:stream:done` frame. **`NULL` and `[]` are different answers**: NULL is a human message, or an AI row written before citations were stored; `[]` is an answer that cited nothing. A column rather than a child table because nothing queries citations on their own — the thread wants them *with* the message, and "which answers cited chunk X" is already `ai_generations.cited_chunk_ids` (Table 29). |
| **client_message_id** | UUID | Nullable | The SENDER's own id. **Exists because WebSocket clients retry in a way HTTP clients do not**: a socket reconnects and a client holding an unacked message re-emits it — correct client behavior that double-posts. Deduped on `(ticket_id, client_message_id)` by a PARTIAL unique index. |
| **edited_at** | TIMESTAMPTZ | Nullable | Set when the sender edits their own message inside the edit window. Lets the thread show "edited" with no separate revision table. |
| **redacted_at** | TIMESTAMPTZ | Nullable | Set when a message is redacted. The row is **not deleted** — `content` is replaced with a fixed placeholder and the row keeps its position in the timeline, the same choice `notifications` makes with `archived_at` over `deleted_at` (§1.12). |
| **redacted_by_id** | UUID | Nullable | Who redacted it (an agent via `ticket.message.moderate`, or the sender within the edit window). Logical reference only — see §1.13. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW(), Indexed | Message dispatch timestamp. |

* **Token Metering:** The RAG worker records the exact prompt/completion counts returned by the provider on every generated message. Billing sums these per tenant since organizations.billing_cycle_start to enforce organizations.monthly_ai_token_budget.
* **Edit & Redaction:** editing is time-boxed for the sender's own messages; agents may edit internal notes past the window via `ticket.message.moderate`. Redaction is content replacement, not row deletion, for the identical reason soft-delete exists elsewhere — something else may already reference this row's position in the thread.

#### **Table 15: message_attachments**

*Files uploaded inside ticket chat threads (e.g., error screenshots, logs), and the files a ticket was opened with. Exactly one owner per row: `message_attachments_one_owner_check`.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique attachment identifier. |
| **message_id** | UUID | Nullable, FK ➔ ticket_messages.id | Parent chat message containing this file; NULL for an opening file. |
| **ticket_id** | UUID | Nullable, FK ➔ tickets.id, Indexed | The ticket whose opening this file belongs to; NULL for a message's file. |
| **file_name** | VARCHAR(255) | NOT NULL | Original filename uploaded by user (e.g., screenshot.png). |
| **file_url** | TEXT | NOT NULL | An internal Firebase Storage object path, same discipline as `users.avatar_url` — see [ADR 0024](./decisions/0024-one-upload-mechanism.md). Not a URL despite the name; resolved to a signed URL only at the moment `GET /attachments/:id/download` (or a message-thread fetch) actually needs one. |
| **file_size_bytes** | BIGINT | NOT NULL | File size in bytes, capped at `MAX_ATTACHMENT_BYTES` = **10 MB** — an order of magnitude below the document cap, because an attachment rides a chat turn rather than a deliberate upload. |
| **mime_type** | VARCHAR(100) | NOT NULL | Internet media type, validated against `ALLOWED_ATTACHMENT_MIME_TYPES` — **12 storable types**: `png`, `jpeg`, `webp`, `heic`, `heif`, `pdf`, `plain`, `markdown`, `csv`, `msword`, `docx`, `xlsx`. Of those, **9 are AI-eligible** (the same list minus the three office formats) and **2 are parse-eligible** (`docx`, `xlsx` — see `extracted_text`). `image/gif` is not storable at all: Gemini does not support it, so it was removed rather than demoted. |
| **extracted_text** | TEXT | Nullable | Markdown extracted from a parse-eligible attachment, for the model. Written once by `confirmNewAttachments` — the single hook both attachment routes reach — and read by `AiAttachmentService`, which sends it as a **text part instead of downloading the file**. **Three states, and only a nullable scalar carries them**: `NULL` = no extraction attempted or it failed (a `.png`, a `.doc`, an ingestion-service that was down); `''` = extraction ran and produced nothing; text = usable. A `TEXT[]` would collapse the first two, because Prisma scalar lists cannot be null — the same trap `documents.ocr_languages` documents on the other side of the wire. Not a second object in storage: a Postgres value has no second path, no second lifecycle and nothing to garbage-collect. A workbook's sheets live *inside* this markdown as `## Sheet: …` headings, so the feed path never branches on format.<br><br>**Two caps, deliberately at different places.** `MAX_EXTRACTED_TEXT_CHARS` = 100,000 (~25k tokens) bounds what is stored for **one** attachment and is enforced at *extraction* — storing the whole thing and trimming on the way out would leave a 50 MB workbook as tens of MB of markdown in Postgres forever, for text nothing will ever send. `MAX_EXTRACTED_TEXT_PER_MESSAGE` = 200,000 bounds what **one message** may send, and can only be enforced at *feed*: extraction sees one attachment at a time, so nothing at confirm knows what an attachment's siblings already spent, and asking would be racy under the concurrent uploads the route is built for. A workbook is additionally capped at `MAX_SHEET_ROWS` = 500 per sheet, applied after it is built, so one 50,000-row sheet cannot consume the budget and hide sheets two onward. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Upload timestamp. |

#### **Table 16: ai_summaries**

*Stores AI Co-pilot auto-summaries generated when tickets escalate to human agents.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique summary identifier. |
| **ticket_id** | UUID | NOT NULL, UNIQUE, FK ➔ tickets.id | One-to-one relationship with active escalated ticket. |
| **summary_text** | TEXT | NOT NULL | Concise bullet-point summary of previous user chat thread. |
| **suggested_action** | TEXT | NOT NULL | Recommended resolution steps for the human agent. |
| **confidence_score** | FLOAT | NOT NULL | AI confidence metric (0.0 to 1.0). |
| **model_name** | VARCHAR(100) | NOT NULL | AI Model invoked (e.g., gpt-4o). |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Summary generation timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Last (re-)generation timestamp. Required because `ticket_id` is `UNIQUE`: re-generating is an **upsert**, not an append — a ticket has one current summary, and the prior one is not history worth keeping since it summarized a thread that has since moved on. |

#### **Table 26: ticket_assignments**

*Assignment lifecycle tracking: who held each ticket, when, which department, and why they were reassigned.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique assignment record ID. |
| **ticket_id** | UUID | NOT NULL, FK ➔ tickets.id, Indexed | Ticket being assigned. |
| **assigned_to_id** | UUID | NOT NULL, FK ➔ users.id, Indexed | Agent receiving the assignment. |
| **assigned_by_id** | UUID | **NOT NULL** | Who made the assignment. No FK (§1.13). **NOT NULL is a fact about the write path, not a preference**: `writeAssignment` is the only writer and takes `requireActor(context)`, and `load` refuses a caller with no identity — so no assignment can happen without an actor. It was nullable for a *system* assignment (auto-routing, escalation rules) **that does not exist**; one would have to enter somewhere other than `writeAssignment` and would bring its own actor with it. `ticket_status_changes.changed_by_id` is the precedent — same shape, decided the same way when it was added. |
| **department_id** | UUID | NOT NULL, FK ➔ departments.id | Department the assigned agent belongs to. Captures which team owned the ticket at this stage (the "category" in ticket taxonomy). |
| **assigned_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the assignment was made. |
| **unassigned_at** | TIMESTAMPTZ | Nullable | When the agent stopped owning the ticket (assignment ended). NULL = currently assigned. |
| **reason** | ENUM | NOT NULL, Default `INITIAL` | Why the assignment was made — **seven values**: `INITIAL` (first assignment, from AI escalation) \| `DEPARTMENT_CHANGE` (the ticket moved queue) \| `ESCALATION` (moved up the expertise chain) \| `UNAVAILABLE` (the holder cannot take it) \| `LOAD_BALANCING` (deliberate distribution) \| `SELF_ASSIGNED` (an agent claimed it from a queue) \| `MANUAL` (admin action). |
| **is_current** | BOOLEAN | NOT NULL, Default false | Flag for the active assignment (always exactly one `is_current=true` per ticket, except before first assignment). Optimizes lookup of current assignee. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Record creation timestamp. |

* **Indexes:** `(ticket_id, is_current=true)` (current assignee lookup); `(assigned_to_id, created_at DESC)` (agent workload history).
* **Unique partial index:** `UNIQUE (ticket_id) WHERE is_current = true` — exactly one active assignment per ticket.
* **Business logic:** When a ticket is escalated or assigned, a row is inserted with `is_current=true`. When reassigned, the prior row's `unassigned_at` is set and `is_current` flipped to false, then a new row inserted with the new assignee. This gives a complete timeline of who handled the ticket and why it changed hands.
* **Denormalization:** `tickets.current_assignee_id` and `tickets.current_department_id` cache the latest `assigned_to_id` and `department_id` for fast query access without joins.

#### **Table 31: ticket_status_changes**

*The status path a ticket took, one row per transition.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique transition record ID. |
| **ticket_id** | UUID | NOT NULL, FK ➔ tickets.id, ON DELETE CASCADE | The ticket that moved. |
| **organization_id** | UUID | NOT NULL | Denormalized from the parent, like every other table here: the tenant filter must not need a join to apply. |
| **from_status** | VARCHAR(20) | Nullable | `TicketStatus`. NULL only on a row recording a ticket's first status, which nothing writes today — every row comes from a transition, which has a `from`. Nullable while `changed_by_id` beside it is not, and that is not an inconsistency: a creation row would genuinely have no prior status and would still have an author. |
| **to_status** | VARCHAR(20) | NOT NULL | `TicketStatus`. |
| **changed_by_id** | UUID | NOT NULL | Who moved it. No FK (§1.13). NOT nullable as a fact about the write path rather than a preference: `transition` checks `requireActor` before it loads the ticket, which refuses a caller with no `sub`, so no transition can happen without an actor. |
| **reason** | TEXT | Nullable | Free text, bounded at both edges. Not the closed enum `ticket_assignments.reason` uses — a reassignment answers "which of seven reasons", a status change answers "what happened". **Agent-facing**: stripped for a caller without queue access on the way out, exactly as an internal note is ([ADR 0023](./decisions/0023-internal-notes-are-stripped-before-serialization.md)); the author's own reasons survive. Being tenant prose it never travels into an audit row or onto `ticket.status_changed`. |
| **changed_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the transition happened. |
| **unannounced_since** | TIMESTAMPTZ | Nullable | Set on an escalation, in the transaction that stores it, until the broker has confirmed its events. `answer-handover` announces again any mark older than a minute, so a broker or auth-service outage delays the announcement and never drops it ([ADR 0056](./decisions/0056-ticket-events-that-make-a-notification-are-durable.md)). A partial index covers the rows where it is set. |
| **notice_id** | UUID | Nullable | The hand-over notice written with this escalation, so the two are announced together. No FK, on purpose: a message goes only with its ticket, as this row does, and a key would scan this table for every message a purge deletes. |

* **Indexes:** `(ticket_id, changed_at)` — the history read, which is always one ticket oldest-first.
* **Why a table and not the audit trail:** the row is written **inside** the transaction that moves the status. `ticket.status_changed` is on NATS and fire-and-forget, so a history built from it would have holes whenever the broker was down. See [ADR 0040](./decisions/0040-ticket-status-history-is-a-table-not-a-trail.md).

#### **Table 32: ticket_read_states**

*How far one user has read one ticket's thread.*

A per-user **watermark**, not per-message receipts: the product wants unread badges, and receipts would be one row per participant per message to answer a question nobody asked.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **ticket_id** | UUID | NOT NULL, FK ➔ tickets.id, ON DELETE CASCADE | The thread. |
| **user_id** | UUID | NOT NULL | The reader. No FK (§1.13). |
| **organization_id** | UUID | NOT NULL | Denormalized so the tenant filter needs no join. |
| **last_read_at** | TIMESTAMPTZ | NOT NULL | A **timestamp, not a message id**. An id cursor costs a subquery per ticket and the list-level count runs that across a page; worse, it can lose its referent — flag a message internal after somebody read past it and a non-agent's cursor points at a row they cannot see, so their unread count silently becomes everything. A timestamp has no referent to lose, and compares directly against `ticket_messages.created_at`, which is already indexed. **Only ever moves forward**: the write is a raw `ON CONFLICT … GREATEST` rather than a Prisma upsert, because a thread view firing `POST …/read` on render has two requests in flight whenever a message lands mid-render, and last-write-wins would let the earlier stamp win and the badge reappear. |

* **Primary key:** composite `(ticket_id, user_id)` — exactly one row per pair, which is the key the upsert wants.
* **Indexes:** `(user_id, ticket_id)` — for the list-level unread count, which reads by user across many tickets.

#### **Table 33: inbound_emails**

*Inbound email idempotency: one row per accepted message.*

Written in the **same transaction** as the ticket or message it produced. Providers retry — Resend redelivers a webhook on any non-2xx for hours — so a redelivery must be a duplicate-key violation rather than a second ticket.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique record ID. |
| **organization_id** | UUID | NOT NULL | The receiving tenant. |
| **message_id** | VARCHAR(255) | NOT NULL | The message's `Message-ID` header, or a synthesized digest when it had none. **255, not 998, and the unit is why**: this column is half of the unique index and Postgres refuses a btree tuple over ~2704 **bytes**, while a length validator counts **characters**. At 998 a multibyte header passes validation and then fails the insert with `index row size exceeds maximum` — not a duplicate-key error, so it surfaces as a 5xx and the provider retries it forever. The endpoint constrains the field to printable ASCII (RFC 5322 `msg-id`), which is what makes characters and bytes the same number. |
| **ticket_id** | UUID | Nullable, FK ➔ tickets.id, **ON DELETE SET NULL** | What the message became. `SetNull`, **never** `Cascade`: this row is the idempotency record for a delivery and has to outlive what it produced — cascade it away with the ticket and the provider's next retry is no longer a duplicate, so the deleted ticket comes straight back. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the delivery was accepted. |

* **Unique:** `(organization_id, message_id)` — **tenant-scoped, not global**. Two tenants can legitimately receive the same `Message-ID` (a customer CCs both, a mailing list fans out) and a global constraint would drop the second silently.
* **Indexes:** `(ticket_id)`.
* See [ADR 0018](./decisions/0018-inbound-email-routing-and-threading.md) for routing and threading.

#### **Table 49: ticket_create_claims**

*A question's create, claimed before any of its files is confirmed.*

A client sends one `clientRequestId` per question and keeps it across retries. The claim is taken before any file is confirmed, so a retry that arrives while the first create is still confirming its files waits for that ticket instead of making a second one without them. The ticket's insert records its id here in the same transaction.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **organization_id** | UUID | NOT NULL, Primary Key (part) | The tenant. |
| **author_id** | UUID | NOT NULL, Primary Key (part) | The person the ticket is for. |
| **client_request_id** | UUID | NOT NULL, Primary Key (part) | The client's id for the question. |
| **ticket_id** | UUID | Nullable | The ticket the claim produced; NULL while the first create is still running. |
| **claimed_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the claim was taken. An unfinished claim older than 2 minutes is taken over; claims older than a day are deleted hourly. |

* **Indexes:** `(claimed_at)`.

#### **Table 50: confirmed_attachments**

*A ticket file confirmed when its upload ended, not yet sent with a write.*

`POST /tickets/attachments/confirm` writes the row; the ticket or message that sends the file deletes it in that write's own transaction, so a file joins exactly one write. Rows unsent after 24 hours are claimed by `swept_at`, their objects deleted through storage-service, and then the rows deleted.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key | Unique record ID. |
| **organization_id** | UUID | NOT NULL | The tenant. |
| **actor_id** | UUID | NOT NULL | Who uploaded it; only they can send it. |
| **upload_path** | TEXT | NOT NULL, UNIQUE | The presign's `pending/` path, so a confirm asked again finds this row. |
| **object_path** | TEXT | NOT NULL, UNIQUE | The committed path, which the write sends. |
| **file_size_bytes** | BIGINT | NOT NULL | The object's size. |
| **mime_type** | TEXT | NOT NULL | The object's content type. |
| **extracted_text** | TEXT | Nullable | A `.docx` or `.xlsx` file's text, read at confirm. |
| **confirmed_at** | TIMESTAMPTZ | NOT NULL, NOW() | When it was confirmed. |
| **swept_at** | TIMESTAMPTZ | Nullable | Set when the sweep claims the row; no write can take it after that. |

* **Indexes:** `(confirmed_at)`.

### **Domain C: Knowledge Base, Ingestion & RAG Metadata**

#### **Table 17: documents**

*Stores top-level enterprise documentation uploaded for AI knowledge indexing.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique document identifier. |
| **organization_id** | UUID | NOT NULL, FK ➔ organizations.id | Tenant isolation boundary. |
| **created_by_id** | UUID | NOT NULL, FK ➔ users.id | Knowledge Manager or Admin who uploaded the document. |
| **title** | VARCHAR(255) | NOT NULL | Document title (e.g., "2026 Employee Handbook"). |
| **file_url** | TEXT | NOT NULL | An internal Firebase Storage object path (`documents` purpose — reserved, not yet wired), same discipline as `users.avatar_url` and `message_attachments.file_url`. Not a URL despite the name. |
| **file_hash** | VARCHAR(64) | NOT NULL, **UNIQUE** *(per tenant, among active rows)* | SHA-256 of the uploaded bytes. **Dedup is PER TENANT** (`documents_org_hash_key`) — global dedup would leak the existence of one tenant's upload to another. |
| **file_type** | VARCHAR(50) | NOT NULL | File extension, from `ALLOWED_DOCUMENT_MIME_TYPES` — **four types: `pdf`, `docx`, `md`, `txt`**. `.doc` (`application/msword`) was **removed from the document pipeline**: a genuine Word 97-2003 file is an OLE compound file, not a zip, so the parser fails on it with a bare error that misses the deterministic-refusal arm and costs three download-and-parse retries to reach a message about zip files. It remains storable as a ticket *attachment* (Table 15), where nothing parses it. |
| **file_size_bytes** | BIGINT | NOT NULL | File size in bytes, capped at `MAX_DOCUMENT_BYTES` = **100 MB** (raised from 25 MB). Checked at presign, before signing, against the tenant's remaining storage quota. |
| **pending_file_url** · **pending_file_type** · **pending_file_size_bytes** · **pending_file_hash** | TEXT · VARCHAR(50) · BIGINT · VARCHAR(64) | Nullable, all four set or none | A replace's new file, waiting for its version to go live. The confirm writes these and leaves the four live columns alone; the staged version's swap moves them across in its transaction and clears them, then supersedes the old object. A failed or canceled update keeps them, so Retry and the reconcile sweep re-run the pending file; a later replace supersedes it. NULL when no replace is pending. |
| **ocr_languages** | VarChar[] | NOT NULL, **no column default** | ISO 639-1 codes the uploader declared for OCR. **`[]` means "not specified", not NULL** — Prisma scalar lists cannot be null, so absent and empty are one value and the parser falls back to `eng`. ISO 639-1 (`vi`, `ja`) rather than tesseract's codes (`vie`, `jpn`); capped at four, ordered (ADR 0035). |
| **is_organization_wide** | BOOLEAN | NOT NULL, Default: true | If true, document is accessible across all departments in the org. |
| **status** | ENUM | NOT NULL, Default: 'PENDING' | Pipeline status: PENDING, PROCESSING, INDEXED, FAILED. **A document with a live version stays `INDEXED`** through a reindex, replace or retry and after one fails; its newest `ingestion_jobs` row carries that run's state. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Upload timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Metadata update timestamp. |
| **file_updated_at** | TIMESTAMPTZ | NOT NULL | When the current file went live: at upload, and at a replace's swap (not its confirm), never on a title or scope edit. `OUTDATED` counts its year from here. |
| **conflicts_checked_at** | TIMESTAMPTZ | Nullable | When the last `CONFLICTING` check of the live version completed; NULL until one has. The nightly sweep picks the oldest unchecked documents. |
| **deleted_at** | TIMESTAMPTZ | Nullable | Soft-delete timestamp (removes doc from active RAG context). |
| **deleted_by_id** | UUID | Nullable, FK ➔ users.id | Knowledge Manager or Admin who soft-deleted this document. |

#### **Table 18: department_documents (Junction Table)**

*Enables Many-to-Many scoping between documents and departments.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Primary Key. |
| **document_id** | UUID | NOT NULL, FK ➔ documents.id, On Delete CASCADE | Referenced document. |
| **department_id** | UUID | NOT NULL, FK ➔ departments.id, On Delete CASCADE | Department granted access to this document. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Link creation timestamp. |

* **Unique Constraint:** (document_id, department_id) prevents duplicate link records.

#### **Table 19: document_chunks**

*Relational text snippets and citation metadata corresponding to vector DB points.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Internal database primary key. |
| **document_id** | UUID | NOT NULL, FK ➔ documents.id | Parent document reference. |
| **chunk_index** | INT | NOT NULL, UNIQUE with `document_id` and `is_staged` | Sequential chunk order in original file (0, 1, 2, 3...). Unique per version, so a staged chunk sits beside its live one. |
| **content_text** | TEXT | NOT NULL | Full raw text extracted for this chunk. |
| **page_number** | INT | Nullable | Source page number (for PDF citation highlighting). |
| **token_count** | INT | NOT NULL | Total tokens in chunk (used for prompt budget calculation). |
| **vector_point_id** | UUID | **Nullable**, UNIQUE, Indexed | The Postgres ⟷ Qdrant bridge — the exact point id of this chunk's vector. **Nullable deliberately**: the pipeline writes chunk rows *before* the Qdrant upsert and fills this in after. `NOT NULL` would force the reverse order, which leaves Postgres claiming vectors that were never stored — the exact failure the write-back ordering exists to prevent. |
| **organization_id** | UUID | NOT NULL, Indexed | **Denormalized from `documents`.** Tenant isolation for the lexical retrieval arm — see below. |
| **is_organization_wide** | BOOLEAN | NOT NULL, Default: true | **Denormalized from `documents`.** Department-scoping clause 1. |
| **department_ids** | UUID[] | NOT NULL, Default: '{}' | **Denormalized from `department_documents`.** Department-scoping clause 2. GIN-indexed for `&&` (array overlap). |
| **is_deleted** | BOOLEAN | NOT NULL, Default: false | **Denormalized from `documents.deleted_at IS NOT NULL`.** Soft-deleted documents leave retrieval immediately without a join. |
| **is_staged** | BOOLEAN | NOT NULL, Default: false | A chunk of a version still being built: invisible to both retrieval arms and to every list and count, until the swap deletes the live rows and clears `is_staged` on these ([ADR 0051](./decisions/0051-a-documents-new-version-is-staged-then-swapped.md)). The same field rides each Qdrant point; a point without it is live. |
| **retrieval_count** | INT | NOT NULL, Default 0 | Times this chunk has been retrieved into a generation's context. Maintained by the daily projection job, **not** written on the hot path. |
| **last_retrieved_at** | TIMESTAMPTZ | Nullable | — |
| **citation_count** | INT | NOT NULL, Default 0 | Times this chunk was actually *cited* in an answer, which is a strictly smaller number than `retrieval_count`. The gap between the two is the interesting signal — see Table 27. |
| **last_cited_at** | TIMESTAMPTZ | Nullable | — |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Ingestion timestamp. |

* **Why four columns are denormalized here.** Hybrid retrieval runs two arms over two stores, and **both must enforce the same four-clause boundary** (§1.2 + soft-delete). The semantic arm reads a Qdrant payload that already carries all four, denormalized deliberately — a filter needing a Postgres round trip per ANN candidate would defeat the index. Without these columns the lexical arm would express the *same rule* as a `document_chunks → documents` join plus an `EXISTS` against `department_documents`, which means the security boundary is **two different queries over different tables** that only a test can prove equivalent. With them, both arms compare the same four fields, and the drift test compares like with like. The same denormalization argument that was accepted for Qdrant applies here for the same reason.
* **Consequence, stated plainly:** `PUT /documents/:id/departments`, `PATCH /documents/:id` (`is_organization_wide`) and `DELETE /documents/:id` now fan out to **both** stores — the identical fan-out already accepted for Qdrant, in the same shape. The ordering rule for that fan-out is in [ADR 0036](./decisions/0036-scope-fanout-order-is-asymmetric.md), and it is not symmetric: restrictions apply to the retrievable stores first.
* **Index:** the FTS index is **composite** — `(organization_id, to_tsvector('simple', content_text))` — so tenant filtering happens *before* text matching. A GIN index on the `tsvector` alone would match text across every tenant's chunks and filter afterwards: not a leak, but a query that slows down precisely as the corpus grows.
* **The usage counters are a projection, not a hot-path write.** They exist because `ai_generations` is retention-rolled (Table 29) and the rollups do not carry chunk ids — so a flag defined as "never retrieved in N months" would silently stop working the moment rollups ship. The daily job projects the ledger's arrays into these counters *before* the retention job trims the rows it read.

#### **Table 20: ingestion_jobs**

*BullMQ background processing job states for asynchronous PDF chunking/embedding.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Primary Key. |
| **document_id** | UUID | NOT NULL, FK ➔ documents.id | Target document being processed. |
| **organization_id** | UUID | NOT NULL | The tenant, denormalized from the parent document so a scoped worklist is one index seek rather than a join. |
| **bullmq_job_id** | VARCHAR(100) | NOT NULL, Indexed | Task ID tracked inside Redis / BullMQ queue. |
| **status** | ENUM | NOT NULL, Default: 'QUEUED' | Steps: `QUEUED`, `PARSING`, `CHUNKING`, `EMBEDDING`, `COMPLETED`, `FAILED`, `CANCELLED`. **`CANCELLED` is a job status only** — a canceled job's *document* is `FAILED`; the row was stopped on request or superseded by a retry. A tenant at the AI cap is **not** a failure: the job stays `QUEUED` and drains at the cycle roll, because throwing would burn the retry budget and end as `FAILED`, which §1.14 forbids. |
| **error_log** | TEXT | Nullable | Why the job stopped. **A deterministic refusal is written here and the worker does not rethrow**: `NoExtractableText` and `DocumentTooComplex` mark the job `FAILED` with a reason on the first attempt, because `attempts: 3` on a document that cannot be ingested spends the embedding budget twice more to reach the same answer. A transient failure — the embedding provider being down — still throws and still retries. Never contains document text. |
| **superseded_by_id** | UUID | Nullable | The retry that replaced this attempt. Claimed under `where: { supersededById: null }`, which is what makes two concurrent retries of one row produce a single new job — a row holding a value can never be retried again. No relation field: the target is always in this table and dies with it under the document cascade. |
| **processed_at** | TIMESTAMPTZ | Nullable | Completion timestamp. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Job registration timestamp. |

#### **Table 27: document_flags**

*Quality signals and conflict detection across the knowledge base.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Flag ID. |
| **organization_id** | UUID | NOT NULL, FK ➔ organizations.id, Indexed | Tenant isolation. |
| **document_id** | UUID | NOT NULL, FK ➔ documents.id, ON DELETE CASCADE | Flagged document. |
| **related_document_id** | UUID | Nullable, FK ➔ documents.id, ON DELETE SET NULL | The document a `CONFLICTING` flag disagrees with. Part of the flag's identity: a document holds one open `CONFLICTING` flag per other document. |
| **related_chunk_id** | UUID | Nullable, FK ➔ document_chunks.id, ON DELETE SET NULL | This document's passage the conflict was found in. Emptied by the next swap, which deletes the live rows. |
| **flag_type** | ENUM | NOT NULL, Indexed | Classification: `OUTDATED` (the current file unreviewed for `DOCUMENT_REVIEW_DAYS`) \| `UNRETRIEVED` (indexed but **never once retrieved** into any generation's context — dead weight) \| `UNCITED` (**retrieved repeatedly but never cited** — it keeps winning a context slot and never earning it, which is worse than being ignored: it displaces documents that would have answered) \| `LOW_CONFIDENCE` (retrieved often, cited in under `LOW_CITATION_RATE` of those retrievals) \| `NEGATIVE_FEEDBACK` (answers citing it rated down, or marked inaccurate, within `FEEDBACK_WINDOW_DAYS`) \| `CONFLICTING` (a judged contradiction with `related_document_id`) \| `PAGES_NOT_INDEXED` (the document indexed, but some pages produced no extractable text — a partial success that a `COMPLETED` status alone would hide). |
| **severity** | ENUM | NOT NULL, Default `INFO` | `INFO \| WARNING \| CRITICAL`. Drives whether it appears in Knowledge Manager dashboards. |
| **detail** | TEXT | NOT NULL | Human-readable finding (e.g., "Conflicts with Handbook §4.2 on PTO carryover: this doc says 5 days, handbook says 10 days"). |
| **confidence_score** | FLOAT | Nullable | The judge's confidence (0.0–1.0) for `CONFLICTING`, raised at `CONFLICT_CONFIDENCE_MIN` or more. Null for every other type. |
| **detected_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the flag was auto-detected by a scheduled job or on-demand analysis. |
| **resolved_at** | TIMESTAMPTZ | Nullable | Timestamp when Knowledge Manager actioned the flag. |
| **resolved_by_id** | UUID | Nullable, FK ➔ users.id, ON DELETE SET NULL | User who resolved the flag. |
| **resolution_comment** | TEXT | Nullable | Why a human resolved it, in their own words. Required by the dismiss route and optional for the other two — a rule at the write rather than a constraint here, because `NOT NULL` would make `FIXED` and `DOCUMENT_REPLACED` invent a string. Bounded at the DTO, never truncated on read. |
| **resolution** | ENUM | Nullable | Action taken: `FIXED` (document was updated), `DISMISSED` (finding is invalid, will not resurface), `DOCUMENT_REPLACED` (the document was removed and a newer version uploaded). |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Flag creation. |

* **Business logic:** every flag is written by `DocumentFlagWriter.raise()`, which holds the policy: no second open flag for the same (document, type, related document); a dismissal suppresses for `DISMISSAL_SUPPRESSION_DAYS`; `FIXED` and `DOCUMENT_REPLACED` suppress nothing. The counter flags (`UNRETRIEVED`, `UNCITED`, `LOW_CONFIDENCE`, `OUTDATED`, `NEGATIVE_FEEDBACK`) are detected per tenant by the daily ledger sequence, over the live version only. The thresholds are constants in `@synapsedesk/contracts`.
* **`OUTDATED` counts from the later of `file_updated_at` and the last time a person resolved an `OUTDATED` flag on the document.** Dismiss and Fixed both mean "reviewed, still current" and silence it for a year; a system resolution doesn't. "Expired year references" in the text are not detected: a year in a passage is as often history as expiry.
* **`NEGATIVE_FEEDBACK` reads ticket-service** (`ListCitedDocumentFeedback`): ratings of AI messages, by `updated_at` within the window, counted once per document each rated answer cited. It needs `NEGATIVE_FEEDBACK_MIN_DOWNVOTES` thumbs-down that are at least half the ratings, or `INACCURATE_CITATION_MIN` "citation inaccurate" marks; that mark is on the answer, so it counts against every document the answer cited. If ticket-service doesn't answer, that tenant's `NEGATIVE_FEEDBACK` is skipped for the night and the other flags still run.
* **`CONFLICTING` is judged, not counted** ([ADR 0052](./decisions/0052-a-conflict-flag-never-names-a-document-its-readers-cannot-open.md)). After a new version goes live, and nightly for unchecked documents, the document's passages are paired with the nearest live passages of other documents (cosine ≥ `CONFLICT_SIMILARITY_MIN`, at most `CONFLICT_PAIRS_PER_DOCUMENT`), and rag-service's judge decides each pair on the tenant's AI allowance (`DOCUMENT_CONFLICT_CHECK`). A flag on A naming B is raised only when every reader of A can open B, and resolved when that stops holding.
* **`UNRETRIEVED` and `UNCITED` are different findings and were previously conflated.** Both read `document_chunks.retrieval_count` / `citation_count` (Table 19), **not** `ai_generations` directly — the ledger is retention-rolled and its per-chunk arrays do not survive, so a flag defined against it would quietly stop firing. `UNRETRIEVED` is `retrieval_count = 0`: nobody's question ever came near this document, so it is either mis-titled or genuinely unwanted. `UNCITED` is `retrieval_count > N AND citation_count = 0`: the retriever keeps selecting it and the generator keeps declining to use it, so it is consuming a context slot that a useful document would otherwise hold. The second is the one worth acting on first, and it is invisible to a flag that only knows about retrieval.

### **Domain D: Analytics, Feedback & Compliance Audit**

#### **Table 48: conflict_verdicts**

*The conflict check's judge, kept per pair of passages as it answers.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique verdict identifier. |
| **organization_id** | UUID | NOT NULL | Tenant the passages belong to. Logical reference only (§1.13). |
| **chunk_id** | UUID | NOT NULL, FK ➔ document_chunks.id, On Delete CASCADE | The checked document's passage. |
| **other_chunk_id** | UUID | NOT NULL, FK ➔ document_chunks.id, On Delete CASCADE, Indexed | The other document's passage. |
| **conflicting** | BOOLEAN | NOT NULL | The judge's answer. |
| **confidence** | FLOAT | NOT NULL | The judge's confidence in it. |
| **detail** | TEXT | NOT NULL | The judge's explanation. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the pair was judged. |

* **Unique:** `(chunk_id, other_chunk_id)`. A pair is judged, and paid for, once: a check that stops partway (the AI cap, a judge failure, a closing worker) keeps what it judged, and the next run judges only the pairs it hasn't.
* **A new document version is judged again by construction:** its chunks are new rows with new ids, and the old verdicts go with the old chunks.

#### **Table 21: ai_response_feedbacks**

*User ratings on AI-generated answers for quality monitoring and RAG refinement.*

> Owned by `ticket-service` (service ownership map), physically in `postgres_ticket` alongside Domain B — **not** `postgres_auth`. "FK ➔ users.id" below is logical; see §1.13. Also see §1.13 for Table 22.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Feedback primary key. |
| **ticket_message_id** | UUID | NOT NULL, Indexed — **no FK, deliberately** | The specific AI answer being evaluated. Both tables live in `postgres_ticket`, so a real FK is *possible* here, and was deliberately not added: a `CASCADE` would silently delete the feedback signal the moment the message it rated is redacted (§Table 14), and "a bad answer was reported" is exactly the fact worth surviving that. |
| **user_id** | UUID | NOT NULL | User who provided rating. Logical reference only — `users` is in `postgres_auth` (§1.13). |
| **organization_id** | UUID | NOT NULL, Indexed | Denormalized so the tenant-scoped feedback list (`GET /feedback`) doesn't need to join back through `ticket_messages` → `tickets` on every row — same reasoning as `tickets.current_assignee_id`. |
| **rating** | INT | NOT NULL | **1** for Thumbs Up, **-1** for Thumbs Down. Constrained to `{1, -1}` at the application layer and by an optional seed-applied `CHECK` (Prisma expresses neither, §7.3 of development-conventions.md). |
| **feedback_text** | TEXT | Nullable | Optional text explanation from user if answer was bad. |
| **citation_accurate** | BOOLEAN | Nullable | User verification if source citations were accurate. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Feedback submission timestamp. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Last change timestamp — a user may revise a 👍 to a 👎, which is why this row is an upsert (see below), not append-only. |

* **Unique constraint:** `(ticket_message_id, user_id)` — one feedback row per user per answer. Submitting again **updates** the existing row rather than inserting a second, so a change of mind doesn't double-count in every quality metric derived from this table.

#### **Table 22: audit_logs**

*Immutable security trail for administrative compliance.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Audit log primary key. |
| **organization_id** | UUID | Nullable, Indexed | Tenant boundary. Logical reference only (§1.13). NULL for platform-level actions taken by a Super Admin (e.g., freezing a delinquent tenant, changing platform configuration), which belong to no single customer — the consumer must never coerce this to the actor's own tenant. |
| **user_id** | UUID | Nullable, Indexed | Actor who performed the action. Logical reference only (§1.13). NULL for system/cron actors, which have no user row acting for them. |
| **action** | VARCHAR(100) | NOT NULL, Indexed | Event name, `SCREAMING_SNAKE` (e.g., `TICKET_ASSIGNED`, `ROLE_UPDATED`, `PLATFORM_ORGANIZATION_STATUS_CHANGED`). Backed by the `AuditAction` enum in `@synapsedesk/contracts`, not a free string — a typo becomes a compile error rather than a row that matches none of its siblings. |
| **resource_type** | VARCHAR(50) | Nullable, Indexed (with action) | What the event happened **to** — `USER`, `DEPARTMENT`, `ROLE`, `ORGANIZATION`, and so on, one member per resource type that publishes events (`AuditResourceType` enum). Kept separate from `action` and from `user_id` (the actor) on purpose: collapsing actor and target is what makes a trail useless in exactly the incident it exists for. |
| **resource_id** | UUID | Nullable, Indexed | The specific instance the action happened to. Logical reference only (§1.13) — its owning table depends on `resource_type` and may not even be in this database. |
| **ip_address** | VARCHAR(45) | Nullable | Client IP the action originated from, as observed by the gateway — never claimed by the caller. Nullable, not `NOT NULL` as an earlier revision of this table specified: a system/cron-triggered action has no request to observe an IP from. |
| **user_agent** | TEXT | Nullable | Client user-agent string, same observed-not-claimed discipline as `ip_address`. Added alongside it because `RecordAuditCommand.origin` (the actual NATS payload every publisher sends) is `{ ip, userAgent }` as one unit — splitting it into "one column now, add the other later" would have been the same mistake this table already avoided by defining the contract before the consumer. |
| **metadata** | JSONB | NOT NULL, Default `'{}'` | A **redacted** before/after diff. Never a password hash, a 2FA secret, or any `*_token_hash`/`code_hash` — the publisher whitelists what it records per resource type; a blacklist forgets the next secret someone adds to a model. |
| **event_id** | UUID | UNIQUE, Nullable | The publisher's id for the ACT, and the reason a redelivery is a no-op. `@unique` rather than an index: at-least-once delivery means the consumer WILL see a message twice, and duplicates here inflate "how many times did X happen" — the question the trail exists to answer. Nullable for rows written before it existed; a NULL is not deduped. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW(), Indexed | Event occurrence timestamp, stamped by the **publisher's** clock, not the consumer's — a consumer restart must not backdate a backlog of events to the moment it caught up. |

* **Populated only by the NATS consumer in `ticket-service`, never by an RPC.** The proto for this module declares no `CreateAuditLog` message — a write path that doesn't exist in the contract cannot be added by accident, and the trail's value depends entirely on nobody being able to write to it directly.
* **At-most-once, by design.** NATS core (not JetStream) can drop a message; `AuditPublisher`'s own contract already treats that as acceptable (*"the trail can have holes when NATS is down"*) rather than a stronger guarantee every write in the system would have to pay for. Revisit only if a gap-free trail becomes a hard requirement — that is an upgrade to both the publisher and this consumer, not a fix to one.

#### **Table 29: ai_generations**

*Append-only ledger of **every** LLM and embedding call the system makes. The single source of truth for AI metering.*

> Added to close a **live metering hole**, not as an audit nicety. Before this table, `monthly_ai_token_budget` was defined as `SUM(ticket_messages.prompt_tokens + completion_tokens)` — but only a **chat answer** is ever persisted as a message. Drafts, summaries, classifications, greeting-intent checks, query reformulations and embeddings were all real spend that the quota gate structurally could not see. A tenant hammering `/ai/draft` could run indefinitely while reporting well under budget.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Ledger entry id. |
| **organization_id** | UUID | NOT NULL, Indexed | Tenant the spend belongs to. Logical reference only (§1.13). |
| **user_id** | UUID | Nullable | Who triggered it. NULL for system-initiated work — ingestion embeddings, scheduled jobs. |
| **ticket_id** | UUID | Nullable, Indexed | The ticket this call served, when there is one. NULL for ingestion and knowledge search. |
| **purpose** | VARCHAR(30) | NOT NULL, Indexed | **Ten values**: `CHAT_ANSWER \| DRAFT \| SUMMARY \| CLASSIFY \| SUGGESTIONS \| GREETING_CLASSIFY \| REFORMULATION \| EMBEDDING \| REVIEW \| INJECTION_CLASSIFY`. The last four are booked by *stages* rather than by surfaces — `REVIEW` inside `Draft`'s critique pass, `INJECTION_CLASSIFY` inside guard Layer B, `GREETING_CLASSIFY` and `REFORMULATION` inside `Chat`'s preprocessing. String, not a Prisma enum (§7.3 of development-conventions.md); the values live in `@synapsedesk/contracts`. |
| **model_name** | VARCHAR(100) | NOT NULL | Exact model string invoked. Required for cost attribution — the same token count costs different money per model. |
| **prompt_tokens** | INT | NOT NULL, Default 0 | Input tokens reported by the provider. An `EMBEDDING` through the Gemini API, which reports no count, is counted in `cl100k_base` tokens: a document's chunks by their stored `token_count`, a question by rag-service's copy of the same pinned encoding. Never zero. |
| **completion_tokens** | INT | NOT NULL, Default 0 | Output tokens. Zero for `EMBEDDING`, which has no completion. |
| **estimated_cost_micros** | BIGINT | NOT NULL, Default 0 | Cost in millionths of a currency unit, computed at write time from `model_name` × tokens. **Money, not tokens, is what a budget is actually protecting** — see §1.14. |
| **latency_ms** | INT | Nullable | Wall-clock duration. Feeds the p95 that tells you whether Tier 1 chat is still fast enough to deflect. |
| **status** | VARCHAR(20) | NOT NULL, Default `SUCCESS` | `SUCCESS \| FAILED \| CANCELLED`. A failed call still consumed prompt tokens and still costs money — recording only successes under-counts spend. |
| **content** | TEXT | Nullable | The generated text. Populated for `DRAFT` (needed to compute acceptance, below) and `SUMMARY`; NULL for `EMBEDDING` and the classification purposes, where it has no value. |
| **retrieved_chunk_ids** | UUID[] | NOT NULL, Default `'{}'` | The `document_chunks` this generation actually saw. Makes "why did it answer that?" answerable after the fact, and feeds knowledge-gap analysis when the array is empty. |
| **cited_chunk_ids** | UUID[] | NOT NULL, Default `'{}'` | The subset of the above the generation actually **cited**. Always a subset; the difference is what the model was given and chose not to use. Without this column, `UNCITED` (Table 27) is not computable and degrades into `UNRETRIEVED` under a misleading name. |
| **attachment_count** | INT | NOT NULL, Default 0 | How many attachment **parts** this generation was given — parts, not files the user attached, because a skipped attachment grounded nothing. Exists because the `empty_retrieval_rate` axis was missing one: that rate counts generations whose `retrieved_chunk_ids` is empty and is read as "the corpus is failing to answer questions it should answer", but a customer who attaches an invoice and asks "what is my Q1 total?" retrieves nothing **correctly** — the corpus was never the intended source — and would land in the numerator of a metric named for knowledge gaps. The `ANSWERING_PURPOSES` filter is about *purpose*; this is about whether the corpus was the intended source at all. **`Default 0` makes it forward-only**: rows written before it existed read as attachment-free and stay in that denominator, so the rate changes definition at the cutover rather than being retroactively corrected. |
| **outcome** | VARCHAR(20) | Nullable | **Drafts only**, set later: `ACCEPTED \| EDITED \| DISCARDED`. NULL until the agent acts (or never, if they ignore it). |
| **resulting_message_id** | UUID | Nullable | The `ticket_messages` row this generation became, once sent. Links a draft to what the agent actually posted. |
| **billing_key** | VARCHAR(200) | Nullable | The unit of work this call was charged for, when a retry can repeat it: an ingestion embedding batch is `embedding:<job>:<model>:<first chunk index>`. NULL for a call nothing retries (every rag-service request). |
| **billed** | BOOLEAN | NOT NULL, Default true | Whether this call counts toward the tenant's spend. A repeat of a unit already billed is kept (the call happened and cost the platform) but unbilled. At most one billed row per key (the partial unique index `ai_generations_billed_key`). **Spend is `SUM(estimated_cost_micros) WHERE billed`.** |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW(), Indexed | — |

* **Indexes:** `(organization_id, created_at DESC)` — the metering sum and the analytics range scans; `(organization_id, purpose, created_at)` — spend broken down by surface; `(ticket_id)` — a ticket's AI history; **GIN on `retrieved_chunk_ids` and `cited_chunk_ids`** — the daily projection into Table 19's usage counters is an array-containment scan, which without GIN is a sequential scan of the largest table in the system.
* **`outcome = DISCARDED` is an absence, so something has to write it.** `ACCEPTED` and `EDITED` arrive from `generatedFromId` when the agent posts. `DISCARDED` never arrives, because ignoring a draft produces no request — so a scheduled sweep sets it: `purpose = 'DRAFT' AND outcome IS NULL AND resulting_message_id IS NULL AND created_at < NOW() - INTERVAL '24 hours'`. Without that job the rows stay `NULL` forever and acceptance rate divides by only the drafts that were used, which reports a number near 100% no matter how bad the drafts are.
* **"Verbatim" must be a normalized comparison.** `ACCEPTED` vs `EDITED` is decided by comparing the sent text against `content`; exact string equality classifies a trailing newline or an editor's whitespace normalization as an edit. Compare after Unicode NFC normalization, whitespace collapse and trim — otherwise the one metric justifying the co-pilot systematically understates itself.
* **The single source of truth for metering.** `ticket_messages.prompt_tokens`/`completion_tokens` remain, but are now a **denormalized convenience** for showing per-message cost in the UI. The quota gate sums *this* table, not a `UNION` across three — and this table is also the reconciliation target for the Redis counter that does the actual runtime check (§1.14).
* **Draft acceptance needs the outcome link, not just the content.** Storing the draft alone tells you how many were generated and nothing about whether the co-pilot helps. When the agent posts their reply the client sends `generatedFromId`; the service compares the sent text against `content` and classifies **ACCEPTED** (verbatim), **EDITED** (used but changed) or **DISCARDED** (never referenced). That is the one metric justifying the feature's cost, and `api-endpoints-plan §4`'s promised *"AI-draft acceptance rate"* is uncomputable without it.
* **Retention, and the one thing it must not break.** This table holds full generated text and grows on every AI call — `GREETING_CLASSIFY` rows especially will be high-volume and individually worthless. They are still **real spend and must be logged**; the volume is handled by retention, not by leaving another metering hole. Aggregate to daily per-(org, purpose, model) rollups after ~90 days and keep the rollups indefinitely; drop `content` first, since it is the bulk of the bytes and the least useful after the fact. **The rollups do not carry `retrieved_chunk_ids` / `cited_chunk_ids`**, so anything defined against those arrays dies when retention ships. That is why chunk usage is projected into `document_chunks` counters (Table 19) daily, and why the projection job must run **before** the retention job over the same window — the ordering is a correctness constraint, not a scheduling preference.
* **Relationship to `ai_summaries` (Table 16):** unchanged. That table holds the *current* summary for display, upserted, deliberately without history. This one is the append-only ledger underneath it — a re-generated summary overwrites there and appends here.

#### **Table 51: ai_transcriptions**

*One row per voice recording turned into text. A record of use, not of spend.*

Transcription runs on speech-service's local Whisper model, on the platform's own CPU, so it has no provider cost to price, and it is not an `ai_generations` row: that table's sums are money (§1.14), and a zero-cost row would dilute its rates. Nothing here gates a request; the per-person rate limit at the gateway is the only limit. The AI usage page shows this cycle's count and minutes beside the spend.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key | Minted by the gateway before the write, so a retried `RecordTranscription` is the same row: the same tenant's id again writes nothing, and another tenant's is refused. |
| **organization_id** | UUID | NOT NULL, Indexed | The tenant. Logical reference only (§1.13). |
| **user_id** | UUID | NOT NULL | The person who dictated. Never NULL: only a person records. |
| **surface** | VARCHAR(20) | NOT NULL | **Two values**: `ASK \| TICKET_REPLY` (a requester's and an agent's reply box both count as `TICKET_REPLY`). A closed set, refused if unknown. String, not a Prisma enum (§7.3 of development-conventions.md); the values live in `@synapsedesk/contracts`. |
| **duration_ms** | INT | NOT NULL | The recording's decoded length, 1 to 61,000 (`MAX_TRANSCRIPTION_MS`). Milliseconds, so a cycle's total doesn't drift by a rounding per row. |
| **language** | VARCHAR(16) | NOT NULL | The language Whisper detected, one of the 99 codes in `TRANSCRIPTION_LANGUAGES` (`@synapsedesk/contracts`). |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the recording was transcribed: the gateway's `occurred_at`, not the write's time. |

* **Indexes:** `(organization_id, created_at DESC)`: the cycle's count and sum.
* **No transcript, no model, no cost.** The words go to the person's chat box and nowhere else; speech-service never logs them.
* **Written after the answer, never before it.** The gateway records the row once speech-service has answered, without holding the response. A failed write is logged and counted (`transcription_ledger_failures_total`, alerted by `TranscriptionLedgerFailures`); the person keeps their text, and the cycle's figures undercount by that row.
* **A retry after a success the client never saw counts twice.** Accepted: the row is a record of use, and nothing is charged.
* **Not retention-rolled.** The rows are small and the cycle's figures read them directly.

#### **Table 30: billing_events**

*Append-only record of every Stripe webhook the system has processed. Exists for idempotency and ordering, not for reporting.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | — |
| **source** | VARCHAR(20) | NOT NULL, Default `STRIPE` | `BillingEventSource` — who **wrote** this row. **`STRIPE` rows order the tenant's timeline; `LOCAL` rows must not.** The monotonic guard takes the newest `PROCESSED` row as the high-water mark and compares Stripe's `created` (whole **seconds**) against it. A locally-produced claim carries `now()` to the millisecond, so without this filter a plan change's own claim makes the webhook it caused look stale — measured: the event settles `SKIPPED_STALE`, entitlements are never written, and the tenant is billed for a plan they do not hold. Defaulted to `STRIPE` because every row that existed before this column was one. |
| **stripe_event_id** | VARCHAR(255) | NOT NULL, **UNIQUE** | Stripe's `evt_…` id. The unique constraint **is** the idempotency mechanism: a redelivered webhook is a duplicate-key violation the handler catches and acknowledges, not a second entitlement write. Webhook delivery is at-least-once, so this is not defensive — it is the normal path. |
| **organization_id** | UUID | Nullable, Indexed | Resolved from `stripe_customer_id`. Nullable because an event can arrive for a customer that has no tenant yet (checkout completed before onboarding finished), and losing the event would be worse than storing it unattached. |
| **event_type** | VARCHAR(100) | NOT NULL, Indexed | `customer.subscription.updated`, `invoice.payment_failed`, … |
| **stripe_created_at** | TIMESTAMPTZ | NOT NULL | **Stripe's** `created`, not ours. This is the monotonic guard: an entitlement write is applied only when this is newer than the newest already applied for the subscription. Webhooks arrive out of order, and without this a delayed `subscription.updated` carrying the old plan lands after an upgrade and silently downgrades a paying tenant. |
| **payload** | JSONB | NOT NULL | The raw event. Kept because entitlement mapping bugs are only diagnosable against what Stripe actually sent, and a re-derivation needs the original. |
| **status** | VARCHAR(20) | NOT NULL, Default `PROCESSED` | `PROCESSED \| SKIPPED_STALE \| SKIPPED_DUPLICATE \| FAILED`. `SKIPPED_STALE` is the monotonic guard firing, and seeing it regularly is information, not noise. |
| **error_log** | TEXT | Nullable | Why a `FAILED` event failed, for replay. |
| **processed_at** | TIMESTAMPTZ | NOT NULL, NOW() | — |

* **Index:** `(organization_id, stripe_created_at DESC)` — the monotonic check reads the newest applied event per tenant on every webhook.
* **Signature verification happens before this table.** An event that fails Stripe's signature check is not recorded — it is rejected at the edge. This table holds events the system accepted as genuine, so a row here means "we believed this and acted on it," which is what makes it useful during an incident.
* **Not soft-deleted, never edited.** §1.6's audit-field policy does not apply: this is an event log, and the closest thing to it in the system is `audit_logs` (Table 22), which is also append-only for the same reason.

#### **Table 34: ticket_daily_stats**

*The daily ticket rollup.*

**Why a table and not a query.** `/analytics/overview` over a quarter is an aggregation across every ticket in a tenant, **on the table serving ticket creation**. A Monday-morning dashboard load competing with the hot path is the failure mode, and no amount of endpoint design fixes it. Not a materialized view either: those cannot be expressed in Prisma, refresh whole rather than incrementally, and a `REFRESH` over a quarter is the same competition moved to a different hour. A plain table written by an idempotent daily job is testable, backfillable and incremental — see [ADR 0009](./decisions/0009-rollups-are-plain-tables.md).

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique rollup row ID. |
| **organization_id** | UUID | NOT NULL | The tenant. |
| **day** | DATE | NOT NULL | A date in the **tenant's** timezone, not UTC. A tenant at UTC+7 whose Monday starts at 17:00 Sunday UTC would otherwise see every daily figure split across two rows, and no consumer could reassemble them. |
| **department_id** | UUID | Nullable | NULL is the tenant-wide row for tickets with no department. Kept as a real dimension rather than summed away, because `?departmentId=` has to agree with `GET /tickets?departmentId=` and a tenant-only rollup could not answer it. |
| **tickets_created** | INT | NOT NULL, Default 0 | Tickets opened that day. |
| **tickets_resolved** | INT | NOT NULL, Default 0 | Tickets resolved that day. |
| **tickets_escalated** | INT | NOT NULL, Default 0 | Tickets escalated to a human that day. |
| **chat_conversations** | INT | NOT NULL, Default 0 | The deflection **pair**, and both are bucketed on the *conversation's* day — a cohort rather than two independent event counts. A conversation started Sunday and deflected Monday counts on Sunday for both, so the ratio is "of conversations started that day, how many needed no human" and cannot exceed 1. Bucketing the numerator on its own resolution day would produce deflection rates above 100% on any day following a busy one. The cost is that today's figure is **provisional** until its conversations close, which is why the job is re-runnable and ranges including today cache briefly. |
| **chat_resolved_without_escalation** | INT | NOT NULL, Default 0 | The numerator of that pair. |
| **first_response_seconds_sum** | INT | NOT NULL, Default 0 | Sum/count pair rather than a stored average, so ranges are summable. |
| **first_response_count** | INT | NOT NULL, Default 0 | Denominator for the human first-response average. |
| **ai_first_response_seconds_sum** | INT | NOT NULL, Default 0 | Split from the human figures **deliberately**. An AI reply in 2 seconds genuinely *is* a first response, and blending it with human response time produces a headline that improves whenever AI usage rises — the metric measuring itself. |
| **ai_first_response_count** | INT | NOT NULL, Default 0 | Denominator for the AI first-response average. |
| **resolution_seconds_sum** | INT | NOT NULL, Default 0 | Sum of time-to-resolution. |
| **resolution_count** | INT | NOT NULL, Default 0 | Denominator for the resolution average. |
| **feedback_positive** | INT | NOT NULL, Default 0 | Thumbs-up on AI answers (Table 21). |
| **feedback_negative** | INT | NOT NULL, Default 0 | Thumbs-down on AI answers. |
| **citation_accurate_count** | INT | NOT NULL, Default 0 | Citations a rater marked accurate. |
| **citation_rated_count** | INT | NOT NULL, Default 0 | Citations rated at all — the denominator. |
| **computed_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the job that wrote this row ran. **Load-bearing rather than decorative**: it goes into the analytics cache key for closed ranges, so a backfill correction invalidates the affected entries automatically instead of serving known-wrong numbers for a day. It is also what an export records (Table 37) so two people exporting "last quarter" a week apart can tell why their numbers differ. |

* **Indexes:** `(organization_id, day)`.
* **Unique:** a **partial pair** applied by the seeder, not `@@unique` in the schema. Prisma cannot express a unique index over a nullable column that treats NULLs as equal, and `department_id` is NULL for unassigned tickets — declaring `@@unique` here would silently permit duplicate tenant-wide rows. See [ADR 0039](./decisions/0039-the-seeder-ddl-block-is-the-list.md).

#### **Table 35: agent_daily_stats**

*The daily per-agent rollup.*

Separate from Table 34 rather than a wider dimension on it: an agent is a person and a department is a queue, and one row per `(day, department, agent)` would multiply the table by agent count for every metric that has nothing to do with agents.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique rollup row ID. |
| **organization_id** | UUID | NOT NULL | The tenant. |
| **day** | DATE | NOT NULL | A date in the tenant's timezone, as in Table 34. |
| **agent_id** | UUID | NOT NULL | The agent. No FK (§1.13) — the display name is hydrated at read time by the gateway. |
| **assigned** | INT | NOT NULL, Default 0 | Tickets assigned to them that day. |
| **resolved** | INT | NOT NULL, Default 0 | Tickets they resolved that day. |
| **messages_sent** | INT | NOT NULL, Default 0 | Messages they sent that day. |
| **resolution_seconds_sum** | INT | NOT NULL, Default 0 | Sum of their time-to-resolution. |
| **resolution_count** | INT | NOT NULL, Default 0 | Denominator for that average. |
| **computed_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the job ran; feeds the cache key exactly as in Table 34. |

* **Unique:** `(organization_id, day, agent_id)` — expressible as `@@unique` here, unlike Table 34, because `agent_id` is NOT NULL.
* **Indexes:** `(organization_id, day)`.

#### **Table 36: ai_generation_daily_stats**

*The daily AI-generation rollup.*

**This one is not an optimization, it is the only durable record.** `ai_generations` (Table 29) is retention-rolled: raw rows aggregate away after ~90 days, so any analytics query written against raw rows silently loses history the moment retention ships. Which makes the **ordering constraint** real — this job must run *before* ledger retention over the same window. Reversed, retention deletes rows this has not read, and every historical figure under-reports forever with nothing to recompute it from.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique rollup row ID. |
| **organization_id** | UUID | NOT NULL | The tenant. |
| **day** | DATE | NOT NULL | A date in the tenant's timezone, not UTC. |
| **purpose** | VARCHAR(30) | NOT NULL | The same ten values as `ai_generations.purpose` (Table 29). **The per-purpose split is the point**: it shows a tenant where their AI budget actually goes, which is rarely where they assume. |
| **model_name** | VARCHAR(100) | NOT NULL | Carried as a dimension so a tier change is visible as a cost change rather than as an unexplained jump. |
| **generations** | INT | NOT NULL, Default 0 | Generation count. |
| **prompt_tokens** | BIGINT | NOT NULL, Default 0 | Prompt tokens consumed. |
| **completion_tokens** | BIGINT | NOT NULL, Default 0 | Completion tokens produced. |
| **cost_micros** | BIGINT | NOT NULL, Default 0 | Micros, and BIGINT, for the same reason the ledger uses them: a tenant's quarterly spend in micros overflows a 32-bit int, and float dollars accumulate rounding error across a million rows. See [ADR 0005](./decisions/0005-meter-cost-not-tokens.md). |
| **latency_ms_sum** | BIGINT | NOT NULL, Default 0 | Sum of generation latency. |
| **latency_count** | INT | NOT NULL, Default 0 | Denominator for the latency average. |
| **failures** | INT | NOT NULL, Default 0 | Generations that failed. |
| **empty_retrievals** | INT | NOT NULL, Default 0 | **The knowledge-gap signal.** A generation that retrieved nothing is a question the corpus could not answer — a content backlog item, not an error, and invisible in every other counter here. |
| **attachment_generations** | INT | NOT NULL, Default 0 | The attachment-grounded slice, rolled up beside the totals above. **Two numbers because the report splits rather than excludes**: dropping attachment-grounded generations from the knowledge-gap report would fix the rate and throw away a real signal — "how many answers came from user files" is worth knowing on its own, and is what tells a Knowledge Manager their corpus is being routed around. This column is the population. |
| **attachment_empty_retrievals** | INT | NOT NULL, Default 0 | How many of that population retrieved nothing. `empty_retrievals` above stays the **total**, so the attachment-free rate is a subtraction rather than a third column that could disagree with the other two. |
| **drafts_accepted** | INT | NOT NULL, Default 0 | The acceptance-rate numerator. |
| **drafts_edited** | INT | NOT NULL, Default 0 | Drafts an agent changed before sending. |
| **drafts_discarded** | INT | NOT NULL, Default 0 | Depends on the sweep: without it the denominator only ever contains drafts that were **used**, and acceptance reports ~100% regardless of quality. |
| **computed_at** | TIMESTAMPTZ | NOT NULL, NOW() | In the analytics cache key for closed ranges, so a backfill correction invalidates instead of serving known-wrong numbers for a day. |

* **Unique:** `(organization_id, day, purpose, model_name)`.
* **Indexes:** `(organization_id, day)`.

#### **Table 37: analytics_exports**

*An async export — of analytics rollups, tickets, or the audit log.*

> **The Prisma model is `Export`; this table keeps its old name deliberately.** The family was named for one of its four kinds and was renamed in code (known-gaps #9), but renaming the *table* is a different change: under [ADR 0044](./decisions/0044-expand-and-contract-never-in-one-release.md) a `RENAME TABLE` in one release breaks the previous image mid-rollout, so it needs an expand-and-contract of its own — and it buys a client nothing, because no client sees a table name. Grep the schema for `model Export`, not `AnalyticsExport`. The enums renamed with the model: `ExportKind` and `ExportStatus`.

`GET /analytics/export` is **not a read**: it creates a job, produces a file and returns a download URL — so it needs an owner, and ticket-service owns most of the source data. An export is a **snapshot with a timestamp in it**: two people exporting "last quarter" a week apart get different numbers if a backfill ran between, so the file records when it was generated and from which rollup run, or it becomes a disputed number in a meeting with nothing to settle it.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique export job ID. |
| **organization_id** | UUID | NOT NULL | The tenant. |
| **requested_by_id** | UUID | NOT NULL | Who asked, so an operator can answer "who exported our ticket history". No FK (§1.13). |
| **kind** | VARCHAR(30) | NOT NULL | `TICKET_DAILY \| AGENT_DAILY \| TICKET \| AUDIT_LOG` — two rollup exports and two row-level ones, which is why `filters` below has three shapes rather than one. |
| **from_day** | DATE | NOT NULL | The range, as the tenant's local dates — the same domain the rollups use. |
| **to_day** | DATE | NOT NULL | Inclusive end of the range. |
| **department_id** | UUID | Nullable | Optional department filter. |
| **timezone** | VARCHAR(64) | Nullable | The tenant's timezone when the export was **requested**. `from_day`/`to_day` are dates in local terms and the row exports compare them against a `timestamptz`; without the zone, a tenant at UTC+7 asking for August gets rollup rows over local August and ticket rows over UTC August — seven hours of skew at each end, in opposite directions, from one stated range. Stored rather than read in the worker for the same reason as `unrestricted`. NULL means UTC. |
| **unrestricted** | BOOLEAN | NOT NULL, Default false | Whether the requester could see **every** ticket when they asked. Captured at request time and not re-derived: the renderer runs later, in a worker with no `CallerContext`, and a permission can be revoked in between. An export must contain what the person could see when they asked — re-deriving would either widen it after a grant or fail it after a revoke, and neither is what they requested. False means the renderer restricts to tickets they authored or are assigned, the same predicate the list applies. |
| **filters** | JSONB | Nullable | The per-kind predicates that are *not* shared — ticket status and assignee, audit action and resource type. JSON because three kinds have three shapes and a column per predicate would be mostly null. **Storage, never a contract**: validated at the service against a per-kind DTO on the way in and never read back as `any`. |
| **status** | VARCHAR(20) | NOT NULL, Default `PENDING` | `PENDING \| READY \| FAILED`. |
| **object_path** | TEXT | Nullable | The object in storage. Absent until the file exists. |
| **row_count** | INT | Nullable | Rows written to the file. |
| **rollup_computed_at** | TIMESTAMPTZ | Nullable | **The disputed-number guard.** The newest `computed_at` across the rollup rows this file was built from, recorded here *and* written into the file, so a reader comparing two exports can see whether the data was recomputed between them rather than guessing. |
| **error_log** | TEXT | Nullable | Why it failed. Present exactly when `status = FAILED`. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | When the export was requested. |
| **completed_at** | TIMESTAMPTZ | Nullable | When the file became available. |

* **Indexes:** `(organization_id, created_at DESC)`.

#### **Table 38: job_runs**

*The scheduled-job heartbeat. One row per job name.*

Present **identically in all four service databases** — `postgres_auth`, `postgres_ticket`, `postgres_ingestion` and `postgres_notification` — a per-service operational table, not a shared one, because a service must be able to record its own liveness without a cross-service write.

The jobs not running was never the real problem; the real problem was that nothing anywhere could tell you they were not running. A failed job at least logs. A job that never runs logs nothing at all.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **job_name** | TEXT | **Primary Key** | The job name from `SCHEDULED_JOBS`, or a step within one. The PK, so recording a run is a single upsert with no read first. |
| **last_started_at** | TIMESTAMP(3) | NOT NULL | When the most recent attempt began. **Not `TIMESTAMPTZ`** — unlike every other timestamp in this model, these three columns are a bare Prisma `DateTime` with no `@db.Timestamptz`, which Postgres stores without a zone. Prisma writes UTC, so the value is correct; a raw SQL reader comparing it with a `TIMESTAMPTZ` column must know it is UTC. |
| **last_succeeded_at** | TIMESTAMP(3) | Nullable | **Preserved across a failure, deliberately.** This is what the staleness alert reads, and clearing it on failure would turn "broken since Tuesday" into "never ran", losing the one piece of information worth having. Nullable because it is null until the *first* success — which is how `checkStaleness` tells "never ran" from "stale". |
| **last_duration_ms** | INT | Nullable | Duration of the last run. |
| **last_error** | TEXT | Nullable | Truncated by `JobRunRecorder` — a driver stack trace is kilobytes and the first line is what anybody reads. |
| **consecutive_failures** | INT | NOT NULL, Default 0 | **Reset to 0 on success.** A count that only ever grows is how a job failing every night for a month reads as one failure. |
| **updated_at** | TIMESTAMP(3) | NOT NULL, auto-updated | Last write to this row. |

* See [ADR 0003](./decisions/0003-bullmq-over-nest-cron.md) for why the jobs run on BullMQ repeats.

#### **Table 42: limit_alert_generations**

*How many times a tenant's limit alarm has **re-armed**, per dimension.*

Present **identically in `postgres_auth` and `postgres_ingestion`** — like `job_runs` (Table 38), a service records its own state without a cross-service write.

**Durable because it defeats a durable guard.** The alert's `notifications.event_id` is derived, so a re-crossing after a recovery would republish an id Domain E's permanent `UNIQUE (recipient_id, event_id)` already holds — and be rejected as a duplicate the tenant never sees. The generation makes each occurrence a new event.

It **cannot** live in Redis beside the alarm *level*: a flush would reset it to zero, the next crossing would republish a held id, and that dimension would stop alerting for that tenant **permanently**, from a transient failure. A counter that steps past a permanent guard must outlive it. The level stays in Redis on purpose — losing that costs at most one duplicate alert, which the durable guard then collapses.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **organization_id** | UUID | NOT NULL | The tenant. |
| **dimension** | VARCHAR(32) | NOT NULL | `seats \| storage \| documents` — `LimitAlertDimension`, stored **verbatim in that union's own lowercase**. A string, not a Prisma enum ([ADR 0001](./decisions/0001-no-prisma-enums.md)). **Lowercase deliberately, and it must stay that way**: the same literal is a segment of `limit-alert:{org}:{dimension}` in Redis *and* of the derived event id `limit:{org}:{dimension}:{threshold}:{gen}` that Domain E dedupes on. Upper-casing this column alone would give one fact two spellings, and the id is the half that cannot be respelled without invalidating every stored `event_id`. §7.3's SCREAMING_SNAKE rule governs enumerated domain values defined for a wire or database contract; these are internal keys of a config array — the same carve-out `subscription_plan_prices.interval` documents. |
| **generation** | INT | NOT NULL, Default 0 | **Incremented once per *recovery*, never per threshold cleared**: falling from 100% to 5% is one recovery, and a counter that skipped values would be a step counter nobody could explain later. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, auto-updated | Last re-arm. |

* **Primary key:** composite `(organization_id, dimension)`.

#### **Table 46: projection_cursors**

*How far a projection has consumed its source, so a re-run counts nothing twice. One row per projection.*

Owned by `ingestion-service`. Today it holds one row, `chunk-usage-projection` — the step that adds generation hits to `document_chunks.retrieval_count` and `citation_count`. Those writes are `+=`, and an `+=` is only correct if no interval is ever projected twice: projecting over an overlapping trailing window instead inflated every counter roughly fourfold and biased "most cited" against recent documents ([known-gaps #29](./reference/known-gaps.md)). A cursor is what makes the addition safe — each run consumes `[until, now)` and advances `until`, so every source row falls in exactly one interval.

**Its own table, not a column on `job_runs`.** `job_runs` is shared by four services through `JobRunRecorder`, and teaching a heartbeat about one rollup's progress would couple the two. More importantly, `job_runs.last_succeeded_at` is a *finish time written after the fact, outside the step's transaction* — a crash between the two writes would leave a cursor that disagrees with the counters it guards.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **name** | VARCHAR(64) | **Primary Key** | The step name from `scheduler.processor.ts`, so this row and the `job_runs` heartbeat for the same step share a key a reader can join by eye. |
| **until** | TIMESTAMPTZ | NOT NULL | **Exclusive** upper bound of the last projected interval, and the next run's **inclusive** lower bound. The value the queries actually used — not the wall clock at which they finished. **Written inside the projection's own transaction**, together with the counter updates it guards: a cursor that could disagree with its own counters would re-project (cursor behind) or skip forever (cursor ahead). |
| **updated_at** | TIMESTAMPTZ | NOT NULL, auto-updated | Last advance. |

### **Domain E: Notifications & Messaging**

#### **Table 23: notifications**

*Per-recipient in-app notification feed with read/archive state and delivery tracking.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique notification ID. |
| **organization_id** | UUID | NOT NULL, FK ➔ organizations.id, Indexed | Tenant isolation. |
| **recipient_id** | UUID | NOT NULL, FK ➔ users.id, Indexed | User receiving the notification. One row per recipient ensures efficient per-user queries. |
| **type** | VARCHAR(100) | NOT NULL, Indexed | Notification category (e.g., `ticket.assigned`, `ticket.status_changed`, `ticket.message_created`, `document.indexed`, `quota.exceeded`). Mirrors NATS event subjects for producer-driven routing. |
| **priority** | ENUM | NOT NULL, Default `NORMAL` | `LOW \| NORMAL \| HIGH \| CRITICAL`. Controls channel eligibility (CRITICAL bypasses quiet hours and digest batching) and digest coalescing. |
| **title** | VARCHAR(255) | NOT NULL | Rendered notification headline captured at write time. |
| **body** | TEXT | Nullable | Rendered notification details captured at write time. Enables safe display even if the referenced resource (e.g., ticket, document) is later deleted. |
| **data** | JSONB | NOT NULL, Default `'{}'` | Deep-link payload: `{ ticketId, ticketNumber, messageId, documentId, actorName }`. Drives SPA navigation. |
| **action_url** | TEXT | Nullable | Relative SPA path for deep-linking (e.g., `/tickets/1042`). |
| **actor_id** | UUID | Nullable, FK ➔ users.id | User who triggered the notification. NULL = system or AI-generated. Enables dismissing own actions. |
| **resource_type** | VARCHAR(50) | Nullable | Resource kind: `ticket \| document \| user \| organization`. |
| **resource_id** | UUID | Nullable, Indexed | Resource instance ID. Enables bulk-read when a resource is opened (e.g., all notifications for a ticket marked read). |
| **group_key** | VARCHAR(200) | Nullable, Indexed | Grouping identifier (e.g., `ticket:123:message`). Multiple notifications with the same key collapse into one row with an incremented `group_count`. |
| **group_count** | INT | NOT NULL, Default 1 | Number of events coalesced into this notification. Displayed as "12 new messages on #1042" rather than 12 separate rows. |
| **group_event_ids** | VARCHAR(100)[] | NOT NULL, **no column default** | The recent event ids that INCREMENTED this group, newest first. Grouping and `event_id` idempotency pull in opposite directions: the INSERT is deduped by the unique index, but an increment has no such protection, so a redelivery can double-count. Bounded to the newest `GROUP_EVENT_WINDOW` entries by the `UPDATE` that writes it. |
| **event_id** | VARCHAR(100) | Nullable | Producer-side idempotency key from NATS event metadata. Prevents duplicate notifications on NATS at-least-once redelivery. |
| **read_at** | TIMESTAMPTZ | Nullable | Timestamp when user marked read. NULL = unread. |
| **archived_at** | TIMESTAMPTZ | Nullable | Timestamp when user dismissed the notification. Hidden from default feed. |
| **expires_at** | TIMESTAMPTZ | Nullable, Indexed | Retention pruning cutoff; old notifications are removed by a scheduled cleanup job. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW(), Indexed | Notification creation timestamp. |

* **Indexes:** `(recipient_id, created_at DESC) WHERE archived_at IS NULL` (feed query); `(recipient_id) WHERE read_at IS NULL AND archived_at IS NULL` (unread badge count); `UNIQUE (recipient_id, event_id) WHERE event_id IS NOT NULL` (NATS redelivery idempotency); `(recipient_id, group_key) WHERE read_at IS NULL AND group_key IS NOT NULL` (group collapse lookup).
* **Exception to RDM §1.6:** No `deleted_at` column — notifications are inherently ephemeral. `archived_at + expires_at` handle retention and user dismissals.

#### **Table 24: notification_deliveries**

*Channel-specific delivery attempts (email, SMS, in-app, webhook) with provider tracking.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Delivery attempt ID. |
| **notification_id** | UUID | NOT NULL, FK ➔ notifications.id, ON DELETE CASCADE | Parent notification. Cascading delete cleans up delivery records. |
| **channel** | ENUM | NOT NULL | `IN_APP \| EMAIL \| SMS \| WEBHOOK`. Transport mechanism. |
| **status** | ENUM | NOT NULL, Default `PENDING` | Delivery state: `PENDING \| SENT \| DELIVERED \| FAILED \| SKIPPED \| BOUNCED`. Distinct from notification.read_at; sent ≠ read. |
| **skip_reason** | VARCHAR(100) | Nullable | Why delivery was skipped if status = SKIPPED (e.g., `USER_PREFERENCE`, `QUIET_HOURS`, `UNVERIFIED_ADDRESS`, `ALREADY_SEEN_IN_APP`, `RATE_LIMITED`). Auditable alternative to silent drops. |
| **target** | VARCHAR(255) | Nullable | Snapshot of recipient's email/phone address at send time (same pattern as `otps.target`). Preserved if the user later changes their contact info. |
| **provider_message_id** | VARCHAR(255) | Nullable, Indexed | For `EMAIL`, the RFC `Message-ID` **this system set** on the send — derived from the send's idempotency key, not Resend's own id — so a customer reply's `In-Reply-To` matches it. For `SMS`, the Twilio SID. Correlates a reply or a provider delivery webhook back to this row. |
| **attempts** | INT | NOT NULL, Default 0 | Retry counter. Incremented on each retry attempt. |
| **error_log** | TEXT | Nullable | Human-readable last error. Same convention as `ingestion_jobs.error_log`. |
| **bullmq_job_id** | VARCHAR(100) | Nullable | Background job reference for retry management via BullMQ. |
| **sent_at** | TIMESTAMPTZ | Nullable | Timestamp when delivery was submitted to provider. |
| **delivered_at** | TIMESTAMPTZ | Nullable | Timestamp when provider confirmed successful delivery (from webhook). |
| **failed_at** | TIMESTAMPTZ | Nullable | Timestamp when delivery was abandoned after max retries. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Delivery attempt creation timestamp. |

* **Unique constraint:** `(notification_id, channel)` — one delivery per notification per channel, upserted if a retry is needed.

#### **Table 25: notification_preferences**

*User opt-in/opt-out and batching settings per notification type and delivery channel.*

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Preference record ID. |
| **user_id** | UUID | NOT NULL, FK ➔ users.id, ON DELETE CASCADE | User whose preference this is. |
| **organization_id** | UUID | NOT NULL, FK ➔ organizations.id, Indexed | Tenant denormalization; enables tenant-scoped preference queries. |
| **type** | VARCHAR(100) | NOT NULL, Indexed | Notification type (e.g., `ticket.assigned`, `document.indexed`) or `'*'` for catch-all default. |
| **channel** | ENUM | NOT NULL | `IN_APP \| EMAIL \| SMS`. Delivery method this preference controls. |
| **is_enabled** | BOOLEAN | NOT NULL, Default true | Whether notifications of this type/channel are active. |
| **digest** | ENUM | NOT NULL, Default `IMMEDIATE` | Batching mode: `IMMEDIATE` (send as it happens) \| `HOURLY` (batch every hour) \| `DAILY` (batch each day) \| `OFF` (suppress). CRITICAL priority notifications bypass digesting. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Record creation. |
| **updated_at** | TIMESTAMPTZ | NOT NULL, NOW() | Last preference change. |

* **Unique constraint:** `(user_id, type, channel)` — one row per (type, channel) pair per user.
* **Resolution order:** Lookup exact `(type, channel)` preference. If missing, fall back to `('*', channel)`. If missing, use hard-coded default (`is_enabled = true`, `digest = IMMEDIATE`). Quiet hours (`quiet_hours_start`, `quiet_hours_end`, `timezone`) live on the `users` table as global settings, not here.

#### **Table 39: inbound_auto_replies**

*One auto-reply per address per tenant per day.*

**A table rather than Redis, and the reason is not convenience.** This service has no Redis client, and adding one for a counter would put the loop guard in a store a flush empties. A flushed limit re-opens the exchange it exists to close — and a mail loop with an auto-responder on the other end is the failure that does not stop on its own.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **organization_id** | UUID | NOT NULL | The tenant. Part of the primary key: the guard is **per tenant**, so one tenant's auto-reply cannot suppress another's to the same address. |
| **email** | VARCHAR(320) | NOT NULL | The address that was replied to. |
| **last_sent_at** | TIMESTAMPTZ | NOT NULL | When the last auto-reply went out. Compared against the window to decide whether to send again. |

* **Primary key:** composite `(organization_id, email)`.
* **Indexes:** `(last_sent_at)` — for the daily prune. Rows older than the window are dead weight, and without a sweep this grows by one row per distinct stranger, forever.

#### **Table 44: webhook_endpoints**

*A tenant-registered receiver for outbound webhooks.*

**Tenant configuration, not a user setting** — which is why `WEBHOOK` is absent from `PREFERENCE_CHANNELS` (Table 25) and why deliveries get their own table: `notification_deliveries` answers *"did we tell this person"*, and a webhook is not telling a person anything.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique endpoint identifier. |
| **organization_id** | UUID | NOT NULL, Indexed | The owning tenant. No FK (§1.13). |
| **url** | VARCHAR(2000) | NOT NULL | HTTPS only — and **the string here is not the control**. The URL is validated when saved and **resolved** when delivered to, and DNS can change in between. The real check runs at connection time on every resolved address, with the connection pinned to a checked one so a rebind has no second resolution to exploit ([known-gaps #26](./reference/known-gaps.md)). |
| **description** | VARCHAR(500) | Nullable | Tenant's own label. |
| **event_types** | TEXT[] | NOT NULL | `NotificationType` values (`ticket.assigned`) — the **public vocabulary, never the NATS subject**. **Never empty**: an endpoint subscribed to zero types is refused at creation rather than created silently useless, and an empty list never means "all". |
| **secret** | VARCHAR(64) | NOT NULL | The HMAC signing key. **Plaintext at rest, like `organizations.inbound_token` and unlike every other secret here** — the others are hashed because we only ever *recognize* them; this one is **replayed** on every send, so a digest is unusable. Unguessable (32 random bytes, hex) and rotatable, never derived. Returned to the caller **once**, in the create response. |
| **previous_secret** | VARCHAR(64) | Nullable | Rotation's overlap, held as **state rather than a job somebody runs**. |
| **previous_secret_expires_at** | TIMESTAMPTZ | Nullable | While this is in the future, deliveries carry **two** signatures so a customer can roll their stored secret without dropping events. |
| **is_active** | BOOLEAN | NOT NULL, Default: true | Whether deliveries are attempted. |
| **disabled_reason** | VARCHAR(500) | Nullable | Why **we** disabled it (auto-disable after sustained failure). NULL for a tenant's own `PATCH` — the distinction the UI renders. |
| **consecutive_failures** | INT | NOT NULL, Default 0 | Consecutive terminal failures, **reset on any delivered event**. At `WEBHOOK_DISABLE_AFTER_FAILURES` the endpoint is disabled, the reason written, and the tenant told at HIGH priority via `webhook.endpoint_disabled` — itself a subscribable type. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | — |
| **updated_at** | TIMESTAMPTZ | NOT NULL, auto-updated | — |

* **Indexes:** `(organization_id, is_active)` — every dispatch asks "which of this tenant's *active* endpoints subscribe to this type", tenant-first like every hot-path index in this schema.

#### **Table 45: webhook_deliveries**

*One **event** delivered (or not) to one endpoint.*

Anchored to the **event**, not to a notification: one POST per event however many people the notification reached, so a row here is a fact about the **integration** rather than about any recipient.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique row identifier. |
| **endpoint_id** | UUID | NOT NULL, FK ➔ webhook_endpoints.id, **ON DELETE CASCADE** | The receiver. Deleting an endpoint discards its delivery history with it. |
| **event_id** | UUID | NOT NULL | The payload `id` the receiver deduplicates on. **Fixed at enqueue**, so five retries of one event send **one id five times** — the property the customer's idempotency depends on. |
| **event_type** | VARCHAR(100) | NOT NULL | `NotificationType` — the public vocabulary, matching the payload's `type`. |
| **payload** | JSONB | NOT NULL | The `WebhookEventPayload`, stored at enqueue. **The row is the source of truth for every retry** — the queue job carries only this row's id — and storing it is also what lets `POST .../test` and a support thread see exactly what a receiver was sent. Serialization to bytes happens once, in the sender, so signing and sending share one string. |
| **status** | VARCHAR(20) | NOT NULL, Default `PENDING` | `PENDING \| DELIVERED \| FAILED`. `PENDING` until the receiver answers 2xx (`DELIVERED`) or every attempt is exhausted (`FAILED`). |
| **attempts** | INT | NOT NULL, Default 0 | Attempts made so far. |
| **response_status** | INT | Nullable | The receiver's last HTTP status — the field that makes `GET .../deliveries` a debugging surface rather than a mystery. |
| **last_error** | VARCHAR(500) | Nullable | The last failure, bounded. |
| **occurred_at** | TIMESTAMPTZ | NOT NULL | When the **event** occurred — the payload's `occurredAt`, not this attempt. Deliveries are unordered, so this is what a receiver sorts by. |
| **delivered_at** | TIMESTAMPTZ | Nullable | When a 2xx was received. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Enqueue timestamp. |

* **Unique:** `(endpoint_id, event_id)` — one row per event per endpoint. **The retry updates its row rather than appending**, so "was this event delivered" has exactly one answer.
* **Indexes:** `(endpoint_id, created_at DESC)` for the debugging read; `(created_at)` for the retention sweep.
* **Pruned by `webhook-retention`** after `WEBHOOK_RETENTION_DAYS`: one row per event per endpoint is unbounded in a way `notification_deliveries` never was.

#### **Table 43: device_tokens**

*Where a person's push notifications go — one row per **app install**.*

**In this database rather than beside `device_sessions` (Table 9) in auth, and the distinction is a lifetime.** A `DeviceSession` is keyed to a refresh-token family and is rotated and revoked with it; a push token **outlives every session**, survives logout on most platforms, and is reissued by the OS on its own schedule. Sharing a table would mean one revoke path deleting rows the other still needs.

| Field Name | Data Type | Constraints / Default | Description & Business Logic |
| :--- | :--- | :--- | :--- |
| **id** | UUID | Primary Key, gen_random_uuid() | Unique row identifier. |
| **user_id** | UUID | NOT NULL, Indexed | Whose device. No FK (§1.13). |
| **organization_id** | UUID | NOT NULL | The tenant. No FK (§1.13). |
| **token** | VARCHAR(512) | NOT NULL, **UNIQUE** | The FCM registration token. **The uniqueness *is* the mechanism**: the same install re-registering must UPDATE rather than accumulate, and a token FCM reassigns to a different user must **move** rather than duplicate — a shared tablet two people sign into must not deliver one person's notifications to the other. An upsert on this column does both, which `(user_id, token)` could not. |
| **platform** | VARCHAR(20) | NOT NULL | `IOS \| ANDROID \| WEB`. A string, not a Prisma enum ([ADR 0001](./decisions/0001-no-prisma-enums.md)). |
| **device_name** | VARCHAR(100) | Nullable | For the settings screen — "iPhone 15, last used 3 days ago". |
| **last_used_at** | TIMESTAMPTZ | Nullable | Touched on a **successful** send, so the settings list can say how stale a device is without a second table. |
| **created_at** | TIMESTAMPTZ | NOT NULL, NOW() | Registration timestamp. |

* **No soft delete, deliberately.** A dead token is not history worth keeping — it is a credential that no longer works, and every read of this table wants only live rows. A `deleted_at` here would mean every send has to filter it, and a token FCM has already rejected would keep being counted in the device total a delivery row reports.
* **Deletion is driven by FCM, on exactly two error codes** — see [known-gaps #23](./reference/known-gaps.md): a code wrongly absent means a dead token lingers harmlessly, while a code wrongly present silently unsubscribes a live device with no way back except reinstalling. Which is why the set is a literal rather than a prefix match, and why an unknown code **keeps**.

## **3. Recommended Foreign Key Cascade Rules**

To prevent accidental database corruption or orphaned child records:

1. **ON DELETE CASCADE:**
   * user_departments ➔ users & departments.
   * user_roles ➔ users & roles (physically `_user_roles`; Prisma generates the CASCADE).
   * role_permissions ➔ roles & permissions (physically `_role_permissions`; Prisma generates the CASCADE).
   * department_documents ➔ documents & departments.
   * ticket_status_changes ➔ tickets (the history dies with the ticket).
   * ticket_read_states ➔ tickets (a watermark into a thread that no longer exists is dead weight).
   * ticket_messages ➔ tickets (If a ticket is hard-deleted, drop its messages).
   * ticket_assignments ➔ tickets (If a ticket is hard-deleted, drop its assignment history).
   * message_attachments ➔ ticket_messages, and ➔ tickets for an opening's files.
   * document_chunks ➔ documents.
   * conflict_verdicts ➔ document_chunks (either passage).
   * device_sessions ➔ users.
   * trusted_devices ➔ users.
   * two_factor_backup_codes ➔ users.
   * otps ➔ users (an expired verification code has no compliance value).
   * password_reset_tokens ➔ users.
   * user_invitations ➔ organizations (offboarding a tenant discards its outstanding invitations; nobody may redeem membership in a tenant that no longer exists).
   * notification_deliveries ➔ notifications (If a notification is hard-deleted, drop delivery records).
   * notifications ➔ users (If a user is hard-deleted, drop their notifications).
   * notification_preferences ➔ users (If a user is hard-deleted, drop their preference settings).
   * document_flags ➔ documents (If a document is hard-deleted, drop quality flags).
   * subscription_plan_prices ➔ subscription_plans (a price with no plan grants nothing).
   * webhook_deliveries ➔ webhook_endpoints (deleting an endpoint discards its delivery history with it).
2. **ON DELETE SET NULL:**
   * deleted_by_id ➔ users.id (If an admin user account is hard-deleted, preserve the deletion timestamp while setting deleted_by_id to NULL).
   * created_by_id ➔ users.id (If creator is deleted, retain the created entity).
   * related_document_id ➔ documents.id (in document_flags; if a related conflicting document is deleted, retain the flag as informational).
   * resolved_by_id ➔ users.id (in document_flags; if a Knowledge Manager is hard-deleted, retain the resolution record).
   * ticket_id ➔ tickets.id (in inbound_emails; **never CASCADE** — the row is the idempotency record for a delivery and must outlive what it produced, or the provider's next retry stops being a duplicate and the deleted ticket comes straight back).
   * actor_id ➔ users.id (in notifications; if the user who triggered the notification is deleted, retain the notification).
   * plan_id ➔ subscription_plans.id (in organizations; a retired plan leaves its subscribers on the entitlement columns, which stay authoritative).
   * invited_by_id, accepted_user_id, revoked_by_id ➔ users.id (in user_invitations; the invitation record outlives any of the accounts referenced by it).
3. **ON DELETE RESTRICT / NO ACTION (Default):**
   * deleted_by_id ➔ users.id (in subscription_plans; retiring a plan is a catalog decision with a blast radius, so the Super Admin who made it stays resolvable for as long as the row does).
   * tickets ➔ users (Do not allow deleting a user if they own active historical support tickets; soft-delete the user instead).
   * documents ➔ organizations.
