import { faker } from '@faker-js/faker';
import { of, throwError } from 'rxjs';
import { status as GrpcStatus } from '@grpc/grpc-js';
import {
  TRANSCRIPTION_MAX_BYTES,
  TranscriptionErrorCode,
  TranscriptionSurface,
  UUID_V4_PATTERN,
} from '@synapsedesk/contracts';
import { fromProtoTimestamp } from '@synapsedesk/grpc-proto';
import { waitUntil } from '@synapsedesk/testing/wait';
import { MetricsRegistry } from '../../src/modules/metrics/metrics.registry';
import {
  API,
  E2eFixture,
  anonymousAgent,
  authenticatedAgent,
  bootstrapE2eTest,
  superAdminAgent,
} from '../utils';
import { grpcError } from '../fixtures/wire';

/**
 * `POST /transcriptions` at the HTTP boundary: the upload, who may call it,
 * speech-service's answers as the client sees them, and the ledger record
 * that follows a success without holding it.
 */
describe('Transcriptions at the HTTP boundary (e2e)', () => {
  let fx: E2eFixture;

  const AUDIO = Buffer.from('a webm recording, as far as the stub knows');
  const URL = `${API}/transcriptions`;

  const wireTranscript = {
    text: 'Where is my invoice?',
    language: 'en',
    languageProbability: 0.99,
    durationMs: 3_120,
  };

  /** A member of an organization, a fresh person each call (the limit is per person). */
  const member = (
    organizationId = faker.string.uuid(),
    sub = faker.string.uuid(),
  ) => authenticatedAgent(fx.app, { organizationId, sub });

  const upload = (
    agent: ReturnType<typeof member>,
    {
      audio = AUDIO,
      contentType = 'audio/webm;codecs=opus',
      surface = TranscriptionSurface.ASK,
    }: { audio?: Buffer; contentType?: string; surface?: string } = {},
  ) =>
    agent
      .post(URL)
      .field('surface', surface)
      .attach('audio', audio, { filename: 'recording.webm', contentType });

  const failures = () =>
    fx.app.get(MetricsRegistry).transcriptionLedgerFailures.get();

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
  }, 30_000);

  beforeEach(() => {
    jest.clearAllMocks();
    fx.stubs.speech.transcribe.mockReturnValue(of(wireTranscript));
    fx.stubs.ledger.recordTranscription.mockImplementation((request) =>
      of({ transcriptionId: request.transcriptionId }),
    );
  });

  afterAll(() => fx.close());

  describe('a success', () => {
    it.each([TranscriptionSurface.ASK, TranscriptionSurface.TICKET_REPLY])(
      '1. **%s: answers the words, and records the transcription for the caller**',
      async (surface) => {
        const organizationId = faker.string.uuid();
        const sub = faker.string.uuid();

        const res = await upload(member(organizationId, sub), { surface });

        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({
          text: 'Where is my invoice?',
          language: 'en',
          durationMs: 3_120,
        });
        expect(fx.stubs.speech.transcribe).toHaveBeenCalledWith(
          // The part's type as busboy reads it: parameters dropped.
          { audio: AUDIO, contentType: 'audio/webm' },
          expect.anything(),
        );
        expect(
          await waitUntil(
            () => fx.stubs.ledger.recordTranscription.mock.calls.length === 1,
            2_000,
          ),
        ).toBe(true);
        const [recorded] = fx.stubs.ledger.recordTranscription.mock.calls[0];
        expect(recorded).toMatchObject({
          organizationId,
          userId: sub,
          surface,
          durationMs: 3_120,
          language: 'en',
        });
        expect(recorded.transcriptionId).toMatch(UUID_V4_PATTERN);
        expect(
          Math.abs(
            fromProtoTimestamp(recorded.occurredAt)!.getTime() - Date.now(),
          ),
        ).toBeLessThan(10_000);
      },
    );

    it('2. **a record that fails is counted and logged, and the person keeps the words**', async () => {
      const before = (await failures()).values[0]?.value ?? 0;
      fx.stubs.ledger.recordTranscription.mockReturnValue(
        throwError(() => grpcError(GrpcStatus.UNAVAILABLE, 'ledger down')),
      );

      const res = await upload(member());

      expect(res.status).toBe(200);
      expect(res.body.data.text).toBe('Where is my invoice?');
      // `waitUntil` answers false on a timeout rather than throwing.
      expect(
        await waitUntil(
          async () => ((await failures()).values[0]?.value ?? 0) === before + 1,
          2_000,
        ),
      ).toBe(true);
    });

    it.each(['audio/mp4', 'audio/x-m4a', 'audio/ogg;codecs=opus', 'AUDIO/WAV'])(
      '3. **accepts %s**, by its base type',
      async (contentType) => {
        const res = await upload(member(), { contentType });

        expect(res.status).toBe(200);
      },
    );
  });

  describe('who may call it', () => {
    it('4. **a caller with no session is 401**, and speech-service is never dialed', async () => {
      const res = await upload(anonymousAgent(fx.app));

      expect(res.status).toBe(401);
      expect(fx.stubs.speech.transcribe).not.toHaveBeenCalled();
    });

    it('5. **a Super Admin with no tenant is refused as every tenant route refuses one**, before dialing', async () => {
      const res = await upload(superAdminAgent(fx.app));

      expect(res.status).toBe(400);
      expect(res.body.error).toBe(
        'This operation is scoped to a tenant; use the platform API!',
      );
      expect(fx.stubs.speech.transcribe).not.toHaveBeenCalled();
    });
  });

  describe('the upload', () => {
    it('6. **over 1 MB is 413 AUDIO_TOO_LARGE**, and never reaches speech-service', async () => {
      const res = await upload(member(), {
        audio: Buffer.alloc(TRANSCRIPTION_MAX_BYTES + 1),
      });

      expect(res.status).toBe(413);
      expect(res.body.details).toEqual({
        code: TranscriptionErrorCode.AUDIO_TOO_LARGE,
      });
      expect(fx.stubs.speech.transcribe).not.toHaveBeenCalled();
    });

    it('7. **exactly 1 MB is accepted**', async () => {
      const res = await upload(member(), {
        audio: Buffer.alloc(TRANSCRIPTION_MAX_BYTES),
      });

      expect(res.status).toBe(200);
    });

    it.each(['video/webm', 'application/octet-stream', 'text/plain'])(
      '8. **a %s file is 415 AUDIO_TYPE_UNSUPPORTED**',
      async (contentType) => {
        const res = await upload(member(), { contentType });

        expect(res.status).toBe(415);
        expect(res.body.details).toEqual({
          code: TranscriptionErrorCode.AUDIO_TYPE_UNSUPPORTED,
        });
        expect(fx.stubs.speech.transcribe).not.toHaveBeenCalled();
      },
    );

    it('9. **a JSON body is 415 AUDIO_TYPE_UNSUPPORTED**: the route is multipart only', async () => {
      const res = await member()
        .post(URL)
        .send({ surface: 'ASK', audio: 'aGVsbG8=' });

      expect(res.status).toBe(415);
      expect(res.body.error).toBe('Send the recording as multipart/form-data!');
      expect(res.body.details).toEqual({
        code: TranscriptionErrorCode.AUDIO_TYPE_UNSUPPORTED,
      });
    });

    it('10. **a form with no recording is 400**', async () => {
      const res = await member().post(URL).field('surface', 'ASK');

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Send the recording in the 'audio' field!");
    });

    it('11. **an unknown surface is 400**, and never reaches speech-service', async () => {
      const res = await upload(member(), { surface: 'DICTATION' });

      expect(res.status).toBe(400);
      expect(fx.stubs.speech.transcribe).not.toHaveBeenCalled();
    });

    it('12. **every other JSON route still refuses multipart** (the exclusion is this route only)', async () => {
      const res = await member()
        .post(`${API}/knowledge/ask`)
        .field('message', 'How many leave days do I get?');

      expect(res.status).toBe(415);
      expect(res.body.error).toBe('Content-Type must be application/json!');
    });
  });

  describe("speech-service's answers", () => {
    it.each([
      [
        'RESOURCE_EXHAUSTED',
        GrpcStatus.RESOURCE_EXHAUSTED,
        'One transcription is running and 4 are waiting.',
        503,
        'Voice transcription is busy. Try again in a moment!',
        TranscriptionErrorCode.TRANSCRIPTION_BUSY,
      ],
      [
        'FAILED_PRECONDITION',
        GrpcStatus.FAILED_PRECONDITION,
        'No speech was heard in the audio.',
        422,
        'No speech was heard!',
        TranscriptionErrorCode.NO_SPEECH,
      ],
      [
        'INVALID_ARGUMENT (too long)',
        GrpcStatus.INVALID_ARGUMENT,
        'The audio is longer than 61 seconds.',
        422,
        'The audio is longer than 61 seconds!',
        TranscriptionErrorCode.AUDIO_UNREADABLE,
      ],
      [
        'INVALID_ARGUMENT (unreadable)',
        GrpcStatus.INVALID_ARGUMENT,
        'The recording could not be read.',
        422,
        'The recording could not be read!',
        TranscriptionErrorCode.AUDIO_UNREADABLE,
      ],
      [
        'UNAVAILABLE',
        GrpcStatus.UNAVAILABLE,
        'connect ECONNREFUSED 127.0.0.1:50256',
        502,
        "The recording couldn't be transcribed!",
        TranscriptionErrorCode.TRANSCRIPTION_FAILED,
      ],
      [
        'INTERNAL',
        GrpcStatus.INTERNAL,
        'Traceback (most recent call last)',
        502,
        "The recording couldn't be transcribed!",
        TranscriptionErrorCode.TRANSCRIPTION_FAILED,
      ],
    ])(
      '13. **%s is %i with its sentence and code**, and nothing is recorded',
      async (_name, code, details, status, error, errorCode) => {
        fx.stubs.speech.transcribe.mockReturnValue(
          throwError(() => grpcError(code, details)),
        );

        const res = await upload(member());

        expect([res.status, res.body.error, res.body.details]).toEqual([
          status,
          error,
          { code: errorCode },
        ]);
        expect(fx.stubs.ledger.recordTranscription).not.toHaveBeenCalled();
      },
    );
  });

  it('13a. **a language code Whisper never detects is a peer bug: 502 TRANSCRIPTION_FAILED**, and nothing is recorded', async () => {
    fx.stubs.speech.transcribe.mockReturnValue(
      of({ ...wireTranscript, language: 'xx' }),
    );

    const res = await upload(member());

    expect([res.status, res.body.error, res.body.details]).toEqual([
      502,
      "The recording couldn't be transcribed!",
      { code: TranscriptionErrorCode.TRANSCRIPTION_FAILED },
    ]);
    expect(fx.stubs.ledger.recordTranscription).not.toHaveBeenCalled();
  });

  describe('the rate limit', () => {
    it('14. **six recordings a minute per person; the seventh is the throttler’s 429**', async () => {
      const sub = faker.string.uuid();
      const organizationId = faker.string.uuid();

      for (let index = 0; index < 6; index += 1) {
        const res = await upload(member(organizationId, sub));
        expect(res.status).toBe(200);
      }
      const seventh = await upload(member(organizationId, sub));
      const someoneElse = await upload(member(organizationId));

      expect(seventh.status).toBe(429);
      expect(seventh.body.error).toMatch(
        /^Too many requests\. Try again in .+!$/,
      );
      expect(seventh.headers['retry-after']).toBeDefined();
      expect(someoneElse.status).toBe(200);
    });
  });
});
