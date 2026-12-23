import { Logger } from '@nestjs/common';
import { LedgerOutboxMetricsCollector } from './ledger-outbox-metrics.collector';
import { MetricsRegistry } from './metrics.registry';

describe('LedgerOutboxMetricsCollector', () => {
  const read = jest.fn();
  let warned: jest.SpyInstance;
  beforeEach(() => {
    warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => {
    warned.mockRestore();
    jest.clearAllMocks();
  });

  const setup = () => {
    const metrics = new MetricsRegistry();
    const collector = new LedgerOutboxMetricsCollector(metrics, {
      read,
    } as never);
    const samples = async () =>
      (
        await Promise.all(
          [
            metrics.outboxEntries,
            metrics.outboxOldestAge,
            metrics.outboxDeadEntries,
          ].map((gauge) => gauge.get()),
        )
      ).map(({ values }) =>
        values.map(({ labels, value }) => ({ labels, value })),
      );
    return { collector, samples };
  };

  it('**exports what rag-service reports, then nothing once it doesn’t answer**', async () => {
    const { collector, samples } = setup();
    const labels = { owner_service: 'rag-service' };
    read.mockResolvedValueOnce({
      entries: 7,
      oldestAgeSeconds: 1_234,
      deadEntries: 2,
    });
    await collector.refresh();

    expect(read).toHaveBeenCalledWith({
      ip: '127.0.0.1',
      userAgent: 'prometheus-scrape',
    });
    await expect(samples()).resolves.toEqual([
      [{ labels, value: 7 }],
      [{ labels, value: 1_234 }],
      [{ labels, value: 2 }],
    ]);
    expect(warned).not.toHaveBeenCalled();

    read.mockRejectedValueOnce(new Error('rag-service is down'));
    await collector.refresh();

    await expect(samples()).resolves.toEqual([[], [], []]);
    expect(warned.mock.calls).toEqual([
      [expect.stringContaining('rag-service is down')],
    ]);
  });
});
