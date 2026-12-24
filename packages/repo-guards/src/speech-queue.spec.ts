import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TRANSCRIPTION_MS } from '@synapsedesk/contracts';

/**
 * The numbers a transcription passes through, held to each other across the
 * toolchain line, as `transcription-languages.spec.ts` holds the language list:
 *
 * - speech-service's queue is no deeper than the gateway's deadline allows, so
 *   the last recording it admits is answered before the gateway gives up;
 * - a client waits longer than the gateway does, so it hears the gateway's
 *   refusal rather than its own timeout;
 * - speech-service takes no recording longer than the ledger's row may hold.
 */
describe('the limits of a transcription', () => {
  /** The one number `pattern` finds in a file; a file without it is a failure. */
  const numberIn = (path: string, pattern: RegExp): number => {
    const text = readFileSync(join(__dirname, '../../..', path), 'utf8');
    const found = pattern.exec(text)?.[1];
    if (!found) throw new Error(`${path} has no ${pattern}`);
    return Number(found.replaceAll('_', ''));
  };

  const deadline = () =>
    numberIn(
      'services/api-gateway/src/modules/transcriptions/speech-grpc.client.ts',
      /^const TRANSCRIBE_DEADLINE_MS = ([\d_]+);$/m,
    );

  /** A slow 60 s recording's time on a quiet machine: Vietnamese, or one Whisper retries (2026-12-23). */
  const SLOW_MS = 10_000;

  it('1. **the last recording admitted is answered within the deadline**', () => {
    const queue = numberIn(
      'services/speech-service/speech_service/server.py',
      /^QUEUE_LIMIT = (\d+)$/m,
    );

    // The one that runs, then each one waiting.
    expect((1 + queue) * SLOW_MS).toBeLessThan(deadline());
  });

  it('2. **a client waits longer than the gateway**', () => {
    expect(
      numberIn(
        'packages/client-logic/src/dictation.ts',
        /^export const TRANSCRIBE_TIMEOUT_MS = ([\d_]+);$/m,
      ),
    ).toBeGreaterThan(deadline());
  });

  it('3. **the longest recording transcribed is the longest a row holds**', () => {
    expect(
      numberIn(
        'services/speech-service/speech_service/audio.py',
        /^MAX_SECONDS = (\d+)$/m,
      ) * 1000,
    ).toBe(MAX_TRANSCRIPTION_MS);
  });
});
