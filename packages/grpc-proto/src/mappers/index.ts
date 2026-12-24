/**
 * @file Conversions between Prisma rows, domain values and the gRPC wire.
 *
 * - `timestamp` — `google.protobuf.Timestamp` and required-field helpers
 * - `peer-contract-error` — what those helpers throw when a peer breaks its contract
 * - `upload-method` — how a presigned upload is sent
 * - `job-health` — a scheduled job's heartbeat row
 * - `enum-bridge` — the factory every domain <-> proto enum pair is built with
 * - `enums` — those pairs
 * - `pagination` — page requests, page meta and their bounds
 *
 * Import from `@synapsedesk/grpc-proto`; this barrel is re-exported there.
 */

export * from './timestamp';
export * from './peer-contract-error';
export * from './upload-method';
export * from './job-health';
export * from './enum-bridge';
export * from './enums';
export * from './pagination';
