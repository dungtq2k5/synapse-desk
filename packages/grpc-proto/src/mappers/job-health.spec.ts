import { toJobHealthRow } from './job-health';

describe('toJobHealthRow', () => {
  it('**carries a job’s last run**', () => {
    expect(
      toJobHealthRow({
        jobName: 'ticket-rollup',
        lastStartedAt: new Date(60_000),
        lastSucceededAt: new Date(30_000),
        lastDurationMs: 0,
        lastError: 'down',
        consecutiveFailures: 2,
      }),
    ).toEqual({
      jobName: 'ticket-rollup',
      lastStartedAt: { seconds: 60, nanos: 0 },
      lastSucceededAt: { seconds: 30, nanos: 0 },
      lastDurationMs: 0,
      lastError: 'down',
      consecutiveFailures: 2,
    });
  });

  it('**leaves out what hasn’t happened yet**, never a date of zero', () => {
    expect(
      toJobHealthRow({
        jobName: 'ticket-rollup',
        lastStartedAt: null,
        lastSucceededAt: null,
        lastDurationMs: null,
        lastError: null,
        consecutiveFailures: 0,
      }),
    ).toEqual({ jobName: 'ticket-rollup', consecutiveFailures: 0 });
  });
});
