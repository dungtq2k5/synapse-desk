import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DocumentChunkerService } from './document-chunker.service';

/**
 * The texts both sides count, with their `cl100k_base` counts. rag-service's
 * `tests/test_token_encoding.py` reads the same file, so a question and a
 * document are charged by one count.
 */
const ROWS = JSON.parse(
  readFileSync(
    join(__dirname, '../../../../../test/fixtures/tokens/cl100k.json'),
    'utf8',
  ),
) as { text: string; tokens: number }[];

/** The count the chunker stores as `token_count`, read through its own method. */
const chunker = new DocumentChunkerService() as unknown as {
  countTokens(text: string): number;
};

describe("the chunker's token counts", () => {
  it.each(ROWS.map((row) => [JSON.stringify(row.text), row] as const))(
    '**%s counts as the shared fixture says**, as rag-service counts it',
    (_label, row) => {
      expect(chunker.countTokens(row.text)).toBe(row.tokens);
    },
  );
});
