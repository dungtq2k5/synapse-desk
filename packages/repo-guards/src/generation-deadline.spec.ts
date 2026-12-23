import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GENERATION_DEADLINE_MS } from '@synapsedesk/contracts';

/**
 * rag-service gives up on a silent model before ticket-service gives up on
 * rag-service, so the failure names the model and frees the call instead of
 * leaving it running behind a caller that has gone.
 *
 * Read across the toolchain line, as `speech-queue.spec.ts` does. The gateway's
 * wait is built from the same constant, so it can't fall below it.
 */
describe('how long a model may say nothing', () => {
  const read = (path: string) =>
    readFileSync(join(__dirname, '../../..', path), 'utf8');

  it('**1. rag-service’s limit is below ticket-service’s deadline**', () => {
    const set = /"GEMINI_IDLE_TIMEOUT_MS", "(\d+)"/.exec(
      read('services/rag-service/rag_service/config.py'),
    );

    expect(set).not.toBeNull();
    expect(Number(set![1])).toBeLessThan(GENERATION_DEADLINE_MS);
  });

  it.each([
    'services/api-gateway/src/modules/tickets/ai-grpc.client.ts',
    'services/api-gateway/src/modules/knowledge/knowledge-grpc.client.ts',
  ])(
    '1b. **%s waits on the shared constant**, never its own number',
    (client) => {
      const source = read(client);

      expect(source).toContain('GENERATION_CALL_DEADLINE_MS,');
      expect(source).not.toMatch(/const GENERATION\w*_MS = [\d_]+;/);
    },
  );

  it('2. and it is the only one: no model has a limit of its own', () => {
    expect(read('services/rag-service/rag_service/config.py')).not.toMatch(
      /GEMINI_\w+_IDLE_TIMEOUT_MS/,
    );
  });
});
