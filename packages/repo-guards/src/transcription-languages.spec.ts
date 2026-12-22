import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TRANSCRIPTION_LANGUAGES } from '@synapsedesk/contracts';

/**
 * One language list for a transcription: contracts' `TRANSCRIPTION_LANGUAGES`
 * (`packages/contracts/src/configs/transcription.config.ts`, what the ledger
 * and the gateway accept) and speech-service's
 * `WHISPER_LANGUAGES` (what its models detect, held to each model's
 * vocabulary by `tests/test_languages.py`). Read across the toolchain line as
 * `token-encoding.spec.ts` reads rag-service's encoding name.
 */
describe('one transcription language list', () => {
  const SPEECH = 'services/speech-service/speech_service/languages.py';

  it('1. speech-service detects exactly the languages contracts names, in the same order', () => {
    const text = readFileSync(join(__dirname, '../../..', SPEECH), 'utf8');
    const tuple =
      /^WHISPER_LANGUAGES: tuple\[str, \.\.\.\] = \(([^)]*)\)/m.exec(text);

    expect(tuple).not.toBeNull();
    const codes = [...tuple![1].matchAll(/"([a-z]+)"/g)].map(
      ([, code]) => code,
    );
    // The floor: a pattern that stopped matching would compare nothing.
    expect(codes).toHaveLength(99);
    expect(codes).toEqual([...TRANSCRIPTION_LANGUAGES]);
  });
});
