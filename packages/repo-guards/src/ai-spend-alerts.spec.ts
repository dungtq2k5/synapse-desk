import { REPO_ROOT } from '@synapsedesk/testing/repo-files';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

/**
 * The AI-spend outbox alerts, held to the gauges the gateway exports and to
 * the tool their annotation tells an operator to run.
 *
 * The alert file is hand-written, so nothing else notices a renamed gauge: the
 * rule would select a series that no longer exists, and an alert on a missing
 * series never fires.
 */
describe('AI-spend outbox alerts', () => {
  const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');

  type Rule = {
    alert: string;
    expr: string;
    annotations: { description: string };
  };
  const rules = (): Rule[] =>
    (
      load(read('docker/prometheus/ai-spend-alerts.yml')) as {
        groups: { rules: Rule[] }[];
      }
    ).groups.flatMap((group) => group.rules);

  const GAUGES = [
    'ai_spend_outbox_entries',
    'ai_spend_outbox_oldest_age_seconds',
    'ai_spend_outbox_dead_entries',
  ];

  it('1. **every gauge a rule selects is one the gateway registers**', () => {
    const registry = read(
      'services/api-gateway/src/modules/metrics/metrics.registry.ts',
    );
    const selected = rules().flatMap(
      (rule) => rule.expr.match(/ai_spend_outbox_\w+/gu) ?? [],
    );

    expect(new Set(selected)).toEqual(new Set(GAUGES));
    for (const gauge of GAUGES) {
      expect(registry).toContain(`name: '${gauge}'`);
    }
  });

  it('1a. **the transcription-record counter is registered, and alerted on**', () => {
    const registry = read(
      'services/api-gateway/src/modules/metrics/metrics.registry.ts',
    );

    expect(registry).toContain(`name: 'transcription_ledger_failures_total'`);
    expect(
      rules()
        .filter((rule) =>
          /\btranscription_ledger_failures_total\b/u.test(rule.expr),
        )
        .map((rule) => rule.alert),
    ).toEqual(['TranscriptionLedgerFailures']);
  });

  it('2. **Prometheus loads the file**', () => {
    expect(read('docker/prometheus/prometheus.yml')).toContain(
      '- /etc/prometheus/ai-spend-alerts.yml',
    );
  });

  it('3. **the dead-entries alert names the tool to list and replay them, and the tool is there**', () => {
    const dead = rules().find((rule) => rule.alert === 'AiSpendOutboxDead');

    expect(dead?.annotations.description).toContain(
      'python -m rag_service.ledger.replay list',
    );
    expect(dead?.annotations.description).toContain(
      'python -m rag_service.ledger.replay replay <generation-id>',
    );
    expect(read('services/rag-service/rag_service/ledger/replay.py')).toContain(
      'def run(',
    );
  });
});
