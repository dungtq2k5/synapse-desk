# 0024 — One upload mechanism: presign → confirm, with a `PendingUpload` record

**Status:** accepted · **Code:** `services/storage-service/`

## Decision

Every file — document, avatar, message attachment — uses the same presign → upload → confirm flow, gated by a server-side `PendingUpload` record.

## Why

- **"Trust whatever path the client confirms" lets a caller confirm an object path from someone else's session.** Guessing a UUID is unlikely, but guessing is not the only way to end up with a stray path.
- Inventing a second upload mechanism per file type multiplies the signed-URL discipline, the tenant path prefix and the deletion story.

## Consequences

- **The stored filename is a UUID, never the original.** The human-readable name is served back through the signed URL's `responseDisposition`, so the object path itself carries nothing worth protecting.
- **The quota gate runs at presign**, before signing — a tenant over `max_storage_bytes` never receives a usable upload URL rather than discovering it after uploading 25 MB.
- **The record names its uploader and its purpose, and confirm checks both.** A caller who isn't the uploader gets the same `NOT_FOUND` as an expired record, on every purpose; and the binder names the purposes it accepts (`expected_purposes`), so a pending avatar or document can't be bound as a ticket's file. A background job is its own uploader: its identity arrives as the same text at presign and at confirm (known gap 71).
- **An upload can precede what owns it.** A ticket's opening files are presigned before the ticket exists, under their uploader's own path (`TICKET_OPENING`, [ADR 0050](./0050-a-tickets-opening-carries-its-own-files.md)).
- **The row is created at confirm, not presign.** An abandoned presign must not leave a row pointing at an object that never arrived. A ticket's file may be confirmed before its message or ticket exists: its record is then a `confirmed_attachments` row, which the write consumes, never a `message_attachments` row ahead of the write.
- `storage-service` is the only holder of storage credentials, and needs no Postgres.
- **Ingest-from-URL is presign with the PUT done by storage-service.** `IngestFromUrl` runs the presign preamble, writes the same `PendingUpload` record, fetches the bytes itself and lands them under `pending/`; confirm is unchanged and cannot tell who wrote the object. One mechanism still — the fetch replaces the client's PUT, nothing else ([ADR 0046](./0046-resend-for-both-directions.md)).
- Tests point at the Firebase emulator, never a real bucket — the same principle as never pointing tests at the dev database. The emulator answers **501** for V4 signed URLs, so the signature itself is the one thing CI cannot cover.
