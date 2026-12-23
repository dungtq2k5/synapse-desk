import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * speech-service's queue is no deeper than the gateway's deadline allows: the
 * last recording it admits is answered before the gateway gives up, and the
 * one after it hears "busy" at once instead of waiting out the deadline.
 *
 * Read across the toolchain line, as `transcription-languages.spec.ts` reads
 * the language list.
 */
describe('the transcription queue and the gateway’s deadline', () => {
  const read = (path: string) =>
    readFileSync(join(__dirname, '../../..', path), 'utf8');

  /** A slow 60 s recording's time on a quiet machine: Vietnamese, or one Whisper retries (2026-12-23). */
  const SLOW_MS = 10_000;

  it('1. **the last recording admitted is answered within the deadline**', () => {
    const queue = /^QUEUE_LIMIT = (\d+)$/m.exec(
      read('services/speech-service/speech_service/server.py'),
    );
    const deadline = /^const TRANSCRIBE_DEADLINE_MS = ([\d_]+);$/m.exec(
      read(
        'services/api-gateway/src/modules/transcriptions/speech-grpc.client.ts',
      ),
    );

    expect(queue).not.toBeNull();
    expect(deadline).not.toBeNull();
    // The one that runs, then each one waiting.
    const lastAnswered = (1 + Number(queue![1])) * SLOW_MS;
    expect(lastAnswered).toBeLessThan(Number(deadline![1].replaceAll('_', '')));
  });
});
