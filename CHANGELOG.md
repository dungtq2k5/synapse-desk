# Changelog

<!-- markdownlint-configure-file { "MD024": { "siblings_only": true } } -->

All notable changes to SynapseDesk are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The public surface a version number covers is the gateway's: the REST API (`docs/reference/openapi.json`), the GraphQL schema (`docs/reference/schema.gql`), the WebSocket events and the webhook payloads.

## [Unreleased]

### Added

- Dictation on the web (Ask and both ticket reply boxes) and in the Android app (Ask and the reply box): speak for up to 60 seconds, and the words land at the cursor, unsent. Analytics › AI usage counts the cycle's voice recordings.
- Voice input: `POST /api/v1/transcriptions` turns a recording of up to 60 seconds into text, which the client puts into the chat box unsent. A new service, `speech-service`, runs Whisper (`small`) on the CPU, detects the language itself, and never stores the audio or logs the words. Refusals carry `details.code` (`NO_SPEECH`, `AUDIO_UNREADABLE`, `TRANSCRIPTION_BUSY`, `TRANSCRIPTION_FAILED`, `AUDIO_TOO_LARGE`, `AUDIO_TYPE_UNSUPPORTED`).
- Each transcription is recorded in `ai_transcriptions`, and `GET /api/v1/analytics/ai-usage` adds this cycle's `totalTranscriptions`, `totalTranscriptionMs` and `billingCycleStart`. Transcription is not charged to the AI allowance.
- `POST /api/v1/tickets/:ticketId/messages` and `POST /api/v1/chat/conversations/:id/messages` take an optional `clientMessageId` (a UUID). The same id again answers the stored message, creates nothing and asks the assistant nothing more, so a retry after a lost reply is safe.

### Changed

- A service answer missing a field it must always send, or carrying an empty or unknown value for an enum it must always fill, is now a 502 with "A service sent an incomplete answer!". It was a 500, or a 502 whose message named the field; the field now goes to the log only.
- An AI spend row with a malformed organization, user, ticket or chunk id is refused, set aside and alerted (`AiSpendOutboxDead`). It was retried forever and never recorded.
- The web app's `Permissions-Policy` allows the microphone for its own pages.
- `POST /api/v1/notifications/read` accepts exactly one form per request. `ids` together with a resource was accepted and is now a 400.
- A tenant on a plan that grants the QUALITY tier is answered by the QUALITY model. Every tenant got the FAST model, whatever its plan. A plan change reaches the next request within a minute.
- A message that asks the assistant over REST (`invokeAi`) returns once the message is stored; the answer arrives afterwards as its own message. Without a socket, the web and the app read the thread again until it does.
- `isInternalNote` together with `invokeAi` is a 400, on REST and on the socket: an answer is posted to the thread, so an internal note can't ask for one.
- Calendar-day fields (analytics ranges, a job backfill, a date of birth, a ticket export's range) accept `YYYY-MM-DD` only. A full timestamp was accepted and then failed further in, as a 500 or as an empty answer that was cached.
- A full name is 2 to 150 characters, trimmed, on every route that takes one. Accepting an invitation took one character and had no maximum.
- An analytics range the plan doesn't allow is a 400. It answered 200 with empty data, which was then cached.
- A Gemini model that sends nothing for 55 seconds fails, for every model. The QUALITY model waited 120 seconds, longer than the services calling it.
- Loading placeholders on the web are gray; they were the accent color.

### Fixed

- "Mark all as read" marks every unread notification, on the web and in the app. It marked only the ones already loaded, and then the button went away. `POST /api/v1/notifications/read` takes a new form for it, `{ all: true, before }`.
- After a dropped connection, the web and the app read the unread count and the notification lists again.
- speech-service and rag-service finish the work they have when they're stopped, and refuse new work at once. In a container both ignored the stop signal, stayed ready, and were killed after the wait.
- An AI answer cut off by rag-service shutting down is still charged and recorded. Its spend could be lost.
- In the Android app, the reply box and two list headers on Ask have the height they were drawn with, and the active tab's highlight stays round after the theme changes.
- An invitee can take the last seat reserved for them. Accepting was refused when every seat was in use or promised, counting the invitation being accepted.
- Internal notes, and files attached to them, never reach the model for an answer posted to the thread, whoever asks and over REST or the socket. A refused opening message is withheld on the streamed path too.
- A draft, summary, suggestion or classification that takes more than 5 seconds is no longer cut off by the gateway with a 504.
- A question sent twice under the same id gets one answer; a retry whose first answer was cut off still gets one.
- The attachment count of an AI answer is recorded, so Knowledge analytics' attachment-grounded rate is no longer always 0.
- A ticket export's text cell that starts with `=`, `+`, `-` or `@` is written as text, not as a formula.
- Department routing offers every department, not the first 100. My requests in the Android app loads page by page and no longer fails past 100 requests.
- Citation accuracy on the documents analytics page is computed over a year or the plan's window, whichever is shorter. Plans with a window under a year never saw it.
- A platform admin can no longer store an invalid organization domain. A hung auth-service no longer holds ticket pages open: every gateway call to a peer has a deadline.
- The payment-failed notification and email write the retry date as "Oct 20, 2026", email headings escape a name once, and the payment-failed email no longer says "No reason given".
- A tenant on an assigned plan sees the plan's name on Billing and Usage, not "Free". Restoring a user fires the seat alarm.
- On the web and in the app: files the assistant couldn't read are never named on an answer that has ended; the reply and edit boxes stop at a message's limit; offline says "Check your connection and try again." where it showed the raw error; a two-step code isn't called wrong when it was never checked; the setup checklist's links work.
- In the Android app, a phone's code field has as many slots as the server's code has digits.
- The demo seeder gives a seeded tenant all eight plan grants; it copied three.

### Upgrading

- `npm run db:apply` applies ingestion-service's `ai_transcriptions` migration.
- `npm run setup:py` now also creates `services/speech-service/.venv` and fetches its Whisper models.
- The Android app needs a new build: dictation adds `expo-audio` and the microphone permission.
- Every environment needs speech-service running and the gateway's `SPEECH_SERVICE_URL` set.
- rag-service's `GEMINI_THINKING_IDLE_TIMEOUT_MS` is gone, and `GEMINI_IDLE_TIMEOUT_MS` defaults to 55000. Remove the first from any environment; a stored value above 55000 for the second makes rag-service outwait its callers.
- Tenants on Pro and Enterprise move to the QUALITY model, which costs more per answer against the same monthly AI allowance.
- The Android app needs a new build.

## [2.0.0] - 2026-12-21

The Android app, and a hardening pass over uploads, sessions and AI spend. The version is major because existing API callers can notice some of the changes: the items marked **Breaking** under Changed list them.

### Added

#### The Android app

- An Android app (Expo, React Native) for end users and agents. It covers Ask with streamed answers and Ask a person, My requests with the live thread, New request, the notification feed and its settings, Knowledge search and articles, and Account (profile, password, two-step verification and sessions).
- Files in Ask, New request and replies, from Files, Photos or the camera, checked against the same limits as on the web.
- Push notifications for an agent's reply (Firebase Cloud Messaging). A tapped notification opens its request.
- Google sign-in through Android's account picker.
- The web and the app share their client logic (`@synapsedesk/client-logic`) and design tokens, so rules such as password checks and file limits are the same on both.

#### Uploads and sending

- `POST /tickets/attachments/confirm` confirms a file as soon as its upload finishes, so sending a message binds it without waiting on storage. When storage refuses a file, the web and the app show storage's reason on the file instead of "Upload failed."
- Presign responses carry `uploadHeaders`, the headers the upload must send.
- `POST /tickets` and `POST /chat/conversations` take an optional `clientRequestId`. A retry with the same id returns the same ticket with its files, never a second one. The web and the app retry a send that got no answer for about 15 seconds, then say it is still being sent.

#### Sessions

- Up to five accounts can each remember the same browser ("Remember this device"), and signing out no longer forgets the device.
- A refresh token presented again within 10 seconds of its rotation gets the same successor, so a lost answer, a retry or a second tab doesn't sign anyone out.
- A refresh that gets no answer is retried once, and the realtime connection re-authenticates afterward.
- A `REFRESH_TOKEN_REPLAYED` audit action, and refreshes counted by outcome (`auth_refresh_total`).

#### AI spend

- AI spend goes through a durable outbox and is retried until the ledger commits it. Its depth, oldest entry and dead entries are exported as metrics, with alerts.
- Spend by the retrieval service raises the 80, 95 and 100 % quota alerts.
- Embeddings are charged in tokens (`cl100k_base`), as the models are priced. An answer whose usage never arrived is charged an estimate instead of nothing.

#### The web client

- On a phone, the header's breadcrumb shows the parent page and the current one.

### Changed

- **Breaking:** nine list routes refuse an unknown `sortBy` with a 400 instead of accepting any string. OpenAPI publishes each route's allowed values: the tenant and platform audit logs, feedback, documents, document flags, ingestion jobs, knowledge articles, and ticket and conversation messages.
- **Breaking:** `GET /platform/roles` no longer accepts `searchTerm`, `includeDeleted` or `organizationId`. It never applied them, and sending them now gets a 400. Its `sortBy` is one of `createdAt`, `name`, `updatedAt` or `userAssigned`.
- **Breaking:** an upload must send the presign's `uploadHeaders`. The bucket refuses an upload larger than declared, and confirming refuses an object larger than its declaration.
- **Breaking:** OpenAPI's Stripe and Resend webhook acknowledgment schemas are renamed to American spelling: `StripeWebhookAcknowledgmentResponseDto` and `ResendWebhookAcknowledgmentResponseDto`, with their response wrappers. The bodies are unchanged; a generated client's type names change.
- Responses publish the values they can hold: `POST /knowledge/ask`'s `status` is `DOC_ANSWER`, `DOC_MISSING` or `REFUSED`, the only three it ever returned. An attachment's `mimeType`, the plan's model tier, permission codes and webhook statuses are published as enums too.
- Dates and times read one way everywhere, month first and on a 12-hour clock ("Oct 21, 2026", "9:12 AM").
- Webhook event types are listed by subject, in one order everywhere.
- An answer is refused, with no citations, when the model finds no relevant source. In a conversation with no history, the answer is to the person's own words, not to the rewritten search text.
- The retrieval service's reranking model ships in its image and is required at startup. Answers are never left unreranked.
- Prompt-injection defense layer B asks a dedicated decision model for Ask and drafts, falling back to the LLM classifier, with the fallback logged.
- Refreshes are rate-limited per session (30 per 15 minutes), under a per-address limit of 600, so people behind one office address no longer share one limit.
- A 500 reads "Internal server error!", ending like every other error message.

### Removed

- ingestion-service's `DOWNLOAD_URL_TTL_SECONDS`: a download link's expiry now comes from storage.

### Fixed

- Two refreshes of the same token at once no longer fork a session. A remembered session's first refresh no longer fails with a 500.
- An impossible date such as 2026-02-30 is refused instead of being read as March 2. A time zone written as a bare offset falls back to UTC instead of being read in the opposite direction.
- An agent's reply that follows an AI answer is pushed to the requester. An auth-service outage delays a notification instead of dropping it.
- A conversation's opening answer is generated once, even when the request is retried.
- A document that quotes a special token such as `<|endoftext|>` is ingested instead of failing.
- A billing-cycle start with milliseconds no longer charges twice. Reconciliation only ever raises the quota counter to the ledger.
- Long file names stay inside their message bubbles on the web and in the app. The date of birth can be typed on a phone's number pad.
- A file size that rounds to 1,024 of one unit reads as 1 of the next. A file with no extension is refused by its own name.
- A tenant's role list counts only that tenant's holders of a system role.
- A trailing slash on the web address no longer reaches links in emails.
- Lookups that used to fail silently now fail loud and name their cause: time zones, billing cycles, quiet hours, feed cursors and stored citations.

### Security

- The tenant-scoped database client scopes nested writes too. Each nested create is stamped with the caller's tenant, and a nested connect, update or delete can't reach another tenant's row.
- The SSRF guard admits public unicast addresses only, in IPv4 and IPv6, by the IANA special-purpose registries.
- An inbound email's sender is the one mailbox its From header names. An address whose quoted local part holds another `@` no longer reads as the domain it names.
- A masked phone number never shows a short number nearly whole.
- Sorting roles by holders no longer reveals how popular a system role is across tenants.
- An access token carries only current permission codes, never retired ones.
- Malformed caller context in internal calls is refused instead of being read as empty.
- The demo's real environment files and tunnel credential are gitignored and kept out of every image's build context.

### Upgrading from 1.0.0

- Run `npm run db:apply`. There are seven new migrations, three in auth-service and four in ticket-service. They move device trust to a `trusted_devices` table, copying what the old columns held, and then drop those columns.
- For the retrieval service, run `npm run setup:py`: it fetches the reranking model and the token encoding file, and the service refuses to start without them. The images already include both.
- Regenerate API clients from `docs/reference/openapi.json`, send each presign's `uploadHeaders` with its upload, and use the published `sortBy` values.

## [1.0.0] - 2026-12-05

The first release: an AI helpdesk with a knowledge base people can ask questions of, and a ticketing system that takes over when the answer isn't in it.

### Added

#### Asking and self-service

- Conversational answers from the tenant's own documents, each citing the passages it used. An answer the documents don't support is refused, not guessed.
- Prompt-injection defense in layers, before retrieval and around generation.
- Escalation from a conversation to a human agent, with the whole thread kept: a conversation is a ticket from its first message.
- Files attached to a question reach retrieval.

#### Tickets and the agent workspace

- A ticket lifecycle (new, open, pending agent, escalated, resolved, closed), with each transition's time and actor recorded.
- Department queues, assignment and reassignment with one of seven reasons, and a full assignment history.
- AI-suggested department and priority, applied only when an agent confirms.
- An AI summary on escalation, and AI-drafted replies with citations that an agent edits and sends. A draft is never sent on its own.
- Internal notes, stripped before anything reaches the customer.
- Live messaging, presence and typing indicators.
- Inbound email becomes a ticket, threaded with the web conversation, and replies to an emailed notification land in the same thread.

#### Knowledge management

- Document upload with parsing, chunking and embedding, including OCR for scanned PDFs.
- New document versions are staged, then swapped, so readers never see a half-indexed document.
- Knowledge articles, per-document visibility, and flags for conflicting passages. A flag never names a document its reader can't open.

#### Organizations, people and access

- Multi-tenant workspaces. Every query on tenant data goes through a tenant-scoped client.
- Sign-up, email verification, password reset, Google sign-in, two-step verification (TOTP) and session management.
- Invitations, departments, and custom roles built from a fixed set of permissions.
- Email-domain allowlists for joining a workspace automatically, limited to domains the workspace has proved it owns.
- A tenant audit log.

#### Plans, billing and limits

- A plan catalog that administrators edit. Each plan states every limit it grants: seats, storage, AI budget, model tier, document and attachment size, document count and analytics range.
- Stripe billing, with pro-rata plan changes and the customer portal.
- A downgrade is refused, with the exact limit named, when current usage wouldn't fit the new plan.
- Tenants can narrow their own limits below their plan, never widen them.
- Every AI call is metered by cost against the plan's budget, and alerts are sent as a workspace nears its seat, storage or document limits.

#### Notifications and integrations

- In-app notifications and a feed, email (Resend), SMS (Twilio) and push (Firebase Cloud Messaging), with per-person preferences.
- Signed outgoing webhooks, with delivery history, secret rotation and test sends.
- A REST API, a GraphQL API and a WebSocket API, documented in `docs/`.

#### Analytics

- Ticket volume, response and resolution times, agent performance, feedback, knowledge gaps and AI usage, by the tenant's own time zone.

#### The platform console

- Super Admin management of organizations, people, roles, plans and plan assignment, scheduled jobs and the platform audit log, behind two-step verification.

#### The web client

- A Next.js client for end users, agents, administrators and the platform console. Every screen is designed at 1440 and 390 px, in light and dark mode.
- Accessibility checked by axe in the end-to-end suite, and Web Vitals gated in CI (LCP ≤ 1 s, CLS ≤ 0.1, INP ≤ 200 ms in the lab).
- A public landing page.

#### Operations

- Seven services behind one gateway: auth, tickets, storage, ingestion, notifications and retrieval (Python), over gRPC, NATS and JetStream.
- Docker images, Kubernetes manifests (Deployments, StatefulSets, Ingress, NetworkPolicy) and a migrate init container per database.
- Readiness probes, Prometheus metrics, and an alert rule for each scheduled job.
- AI providers set per deployment: Gemini, or local models through Ollama.

### Known limitations

- [`docs/reference/known-gaps.md`](docs/reference/known-gaps.md) lists the gaps that are still open.
- [`docs/reference/launch-checklist.md`](docs/reference/launch-checklist.md) lists what a first deploy must do that the repository can't do for itself, such as TLS on the Ingress.

[Unreleased]: https://github.com/dungtq2k5/synapse-desk/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/dungtq2k5/synapse-desk/compare/v1.0.0...v2.0.0
[1.0.0]: https://github.com/dungtq2k5/synapse-desk/releases/tag/v1.0.0
