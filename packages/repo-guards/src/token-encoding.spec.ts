import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHUNK_TOKENIZER } from '@synapsedesk/contracts';
import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * One encoding name for a token count: contracts' `CHUNK_TOKENIZER` (what
 * ingestion-service counts a chunk in) and rag-service's `ENCODING_NAME` in
 * `rag_service/token_encoding.py` (what it counts a question in).
 *
 * These rows hold the names. The behavioral half is the shared fixture
 * `test/fixtures/tokens/cl100k.json`, whose counts both sides must reproduce.
 */
describe('one token encoding', () => {
  const RAG = 'services/rag-service/rag_service/token_encoding.py';
  const SELF = 'packages/repo-guards/src/token-encoding.spec.ts';

  it('1. rag-service counts in the encoding contracts names', () => {
    const text = readFileSync(join(__dirname, '../../..', RAG), 'utf8');
    const match = /^ENCODING_NAME = "([^"]+)"$/m.exec(text);

    expect(match).not.toBeNull();
    expect(match![1]).toBe(CHUNK_TOKENIZER);
  });

  it('2. no getEncoding call names an encoding by a literal', () => {
    const files = repoFiles(
      'services/**/*.ts',
      'apps/**/*.ts',
      'apps/**/*.tsx',
      'packages/**/*.ts',
      'test/**/*.ts',
      'scripts/**/*.ts',
      'scripts/**/*.mjs',
      'scripts/**/*.cjs',
    ).filter(
      (file) =>
        !file.startsWith('packages/contracts/') &&
        !file.includes('/generated/') &&
        file !== SELF,
    );
    const violations = readListed(files).flatMap(({ path, text }) =>
      [...text.matchAll(/getEncoding\(\s*['"`][^'"`]*['"`]/g)].map(
        ([match]) => `${path}: ${match}) — use CHUNK_TOKENIZER`,
      ),
    );

    expect(violations).toEqual([]);
  });
});
