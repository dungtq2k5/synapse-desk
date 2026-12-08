import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { status } from '@grpc/grpc-js';
import { withHttpStatus } from '@synapsedesk/core';
import { isDraftRefusal } from './refusal';

/** The refusal half ai-settings.contract.json pins; rag-service asserts its own. */
describe('isDraftRefusal (cross-language contract)', () => {
  const { draftRefusal } = JSON.parse(
    readFileSync(
      join(
        dirname(require.resolve('@synapsedesk/contracts/package.json')),
        'src/configs/ai-settings.contract.json',
      ),
      'utf8',
    ),
  ) as {
    draftRefusal: { grpcCode: keyof typeof status; httpStatus: number };
  };

  it("**recognizes rag-service's refusal as the contract states it**", () => {
    expect(
      isDraftRefusal({
        code: status[draftRefusal.grpcCode],
        details: withHttpStatus(draftRefusal.httpStatus, 'Any sentence'),
      }),
    ).toBe(true);
  });

  it('and not a failure that carries another status', () => {
    expect(
      isDraftRefusal({
        code: status[draftRefusal.grpcCode],
        details: withHttpStatus(503, 'Any sentence'),
      }),
    ).toBe(false);
  });
});
