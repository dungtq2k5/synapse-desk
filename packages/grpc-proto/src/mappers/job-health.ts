import type { JobRunStatusRow } from '@synapsedesk/nest-common';
import { toProtoTimestamp, type ProtoTimestamp } from './timestamp';

/** One job's heartbeat on the wire: the shape every service's proto declares. */
export type JobHealthRow = {
  jobName: string;
  lastStartedAt?: ProtoTimestamp;
  lastSucceededAt?: ProtoTimestamp;
  lastDurationMs?: number;
  lastError?: string;
  consecutiveFailures: number;
};

/** A `job_runs` row as the wire carries it: what hasn't happened yet is absent. */
export function toJobHealthRow(row: JobRunStatusRow): JobHealthRow {
  return {
    jobName: row.jobName,
    lastStartedAt: row.lastStartedAt
      ? toProtoTimestamp(row.lastStartedAt)
      : undefined,
    lastSucceededAt: row.lastSucceededAt
      ? toProtoTimestamp(row.lastSucceededAt)
      : undefined,
    lastDurationMs: row.lastDurationMs ?? undefined,
    lastError: row.lastError ?? undefined,
    consecutiveFailures: row.consecutiveFailures,
  };
}
