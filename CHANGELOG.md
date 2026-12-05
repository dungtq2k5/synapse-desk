# Changelog

All notable changes to SynapseDesk are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The public surface a version number covers is the gateway's: the REST API (`docs/reference/openapi.json`), the GraphQL schema (`docs/reference/schema.gql`), the WebSocket events and the webhook payloads.

## [Unreleased]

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

[Unreleased]: https://github.com/dungtq2k5/synapse-desk/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/dungtq2k5/synapse-desk/releases/tag/v1.0.0
