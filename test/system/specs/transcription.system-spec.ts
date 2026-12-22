/**
 * @file A voice recording through the real stack: the gateway, speech-service
 * running Whisper `tiny`, and ingestion-service's ledger. One recording, its
 * words back, and the `ai_transcriptions` row the gateway records afterwards.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Session, expectOk } from '../utils/client';
import { ingestionDb } from '../utils/db';
import { DEMO_PASSWORD, seededActors } from '../utils/seeded-actor';
import { REPO_ROOT } from '../utils/services';

describe('Voice input', () => {
  const ingestion = ingestionDb();
  const session = new Session();
  let userId: string;
  const started = new Date();

  afterAll(async () => {
    // The row is this test's; the demo dataset's own usage stays as it was.
    if (userId) {
      await ingestion.aiTranscription.deleteMany({
        where: { userId, createdAt: { gte: started } },
      });
    }
    await ingestion.$disconnect();
  });

  it('1. **a browser recording becomes words, and the transcription is recorded on the ledger**', async () => {
    const { colleague } = await seededActors();
    userId = expectOk(
      await session.post<{ user: { id: string } }>('/auth/login', {
        email: colleague.email,
        password: DEMO_PASSWORD,
      }),
      `login as ${colleague.email}`,
    ).user.id;

    const form = new FormData();
    form.append('surface', 'TICKET_REPLY');
    form.append(
      'audio',
      new Blob(
        [
          readFileSync(
            join(REPO_ROOT, 'services/speech-service/tests/fixtures/en15.webm'),
          ),
        ],
        { type: 'audio/webm;codecs=opus' },
      ),
      'recording.webm',
    );

    const words = expectOk(
      await session.upload<{
        text: string;
        language: string;
        durationMs: number;
      }>('/transcriptions', form),
      'POST /transcriptions',
    );

    // `tiny` is small: the language and key words, never the exact text.
    expect(words.language).toBe('en');
    expect(words.text.toLowerCase()).toContain('mountain');
    expect(words.durationMs).toBeGreaterThan(14_900);

    // The record is written after the response, so it may trail it.
    const find = () =>
      ingestion.aiTranscription.findFirst({
        where: { userId, createdAt: { gte: started } },
      });
    let row = await find();
    for (let attempt = 0; attempt < 50 && !row; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      row = await find();
    }
    expect(row).toMatchObject({
      userId,
      surface: 'TICKET_REPLY',
      durationMs: words.durationMs,
      language: 'en',
    });
  });
});
