import { REPO_ROOT } from '@synapsedesk/testing/repo-files';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

describe('The AI tier (unit)', () => {
  describe('Ticket-service names no model', () => {
    it('6. Contains no model-name literal ANYWHERE', () => {
      // Applied to the service that should never have one. `ticket-service`
      // calls rag-service, which resolves settings itself — so this service
      // never sees a model name as an input, which is the easiest possible
      // version of the model-literal rule. The check is repo-wide; this asserts it for the one
      // service the doc calls out by name.
      const output = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'scripts/check-model-literals.mjs')],
        { encoding: 'utf8' },
      );

      expect(output).toContain('No model-name literals');
    });

    it('7. Takes no model name as an INPUT on any co-pilot call', () => {
      // The subtler version the lint cannot see: a `modelName` PARAMETER would
      // let a caller pick the premium tier for free. `modelName`
      // appears only as an output field, never as something passed in.
      const source = readFileSync(
        join(
          REPO_ROOT,
          'services/ticket-service/src/modules/ai-client/rag-client.service.ts',
        ),
        'utf8',
      );

      const parameterLists = [...source.matchAll(/\(([^)]*)\)\s*:\s*Promise</g)]
        .map((match) => match[1])
        .join(' ');

      expect(parameterLists).not.toMatch(/model/i);
    });
  });
});
