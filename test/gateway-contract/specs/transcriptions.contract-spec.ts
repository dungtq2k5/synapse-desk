/**
 * @file `POST /transcriptions` against the built gateway: the multipart
 * upload, who may dictate, speech-service's answers as the client sees them
 * (each with its `details.code`), the per-person limit, and the
 * `RecordTranscription` the gateway sends ingestion-service after a success.
 * speech-service is a fake programmed per row, so the 503 is its
 * RESOURCE_EXHAUSTED rather than a queue actually filled.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sign } from 'jsonwebtoken';
import { status as GrpcStatus } from '@grpc/grpc-js';
import {
  OrgStatus,
  TRANSCRIPTION_MAX_BYTES,
  TranscriptionErrorCode,
  TranscriptionSurface,
  UUID_V4_PATTERN,
} from '@synapsedesk/contracts';
import { toProtoOrgStatus } from '@synapsedesk/grpc-proto';
import { API } from '../utils/client';
import { type Gateway, GATEWAY_ENV, startGateway } from '../utils/gateway';
import { type Peers, startPeers, TEST_KEYS } from '../utils/peers';
import { readRunState } from '../utils/run-state';
import { rowFor } from '../utils/pending';

/** speech-service's own test recording: Chrome's format. */
const RECORDING = readFileSync(
  join(__dirname, '../../../services/speech-service/tests/fixtures/en15.webm'),
);

const RECORD = 'AiLedgerService/RecordTranscription';
const TRANSCRIBE = 'SpeechService/Transcribe';

describe('transcriptions', () => {
  let gateway: Gateway;
  let peers: Peers;

  const ORGANIZATION = 'cccccccc-0000-4000-8000-cccccccccccc';

  /** A member holding no permission code; a fresh person unless named. */
  const member = (sub: string = randomUUID()) =>
    cookie({ sub, organizationId: ORGANIZATION, isSuperAdmin: false });

  const cookie = (claims: Record<string, unknown>) =>
    `${GATEWAY_ENV.JWT_ACCESS_NAME}=${sign(
      {
        departmentIds: [],
        permissionCodes: [],
        isEmailVerified: true,
        ...claims,
      },
      TEST_KEYS.access(),
      { algorithm: 'RS256', expiresIn: '15m' },
    )}`;

  const transcribe = async ({
    cookieHeader = member(),
    audio = RECORDING,
    type = 'audio/webm;codecs=opus',
    surface = TranscriptionSurface.ASK,
  }: {
    cookieHeader?: string | null;
    audio?: Uint8Array;
    type?: string;
    surface?: string;
  } = {}) => {
    const form = new FormData();
    form.append('surface', surface);
    form.append(
      'audio',
      new Blob([Uint8Array.from(audio)], { type }),
      'recording.webm',
    );
    const response = await fetch(`${gateway.baseUrl}${API}/transcriptions`, {
      method: 'POST',
      headers: cookieHeader ? { cookie: cookieHeader } : {},
      body: form,
    });
    const text = await response.text();

    return {
      status: response.status,
      headers: response.headers,
      body: (text ? JSON.parse(text) : undefined) as {
        data?: { text: string; language: string; durationMs: number };
        error?: string;
        details?: { code?: string };
      },
    };
  };

  const recorded = async () => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const calls = peers.ingestion.calls(RECORD);
      if (calls.length > 0) return calls;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return peers.ingestion.calls(RECORD);
  };

  beforeAll(async () => {
    const { redisUrl, natsUrl } = readRunState();
    peers = await startPeers();
    gateway = await startGateway({
      ...peers.env,
      REDIS_URL: redisUrl,
      NATS_URL: natsUrl,
    });
  }, 90_000);

  afterAll(async () => {
    await gateway.stop();
    await peers.stop();
  });

  beforeEach(() => {
    peers.reset();
    peers.auth.on('OrganizationService/GetOrganizationStatus').always({
      status: toProtoOrgStatus(OrgStatus.ACTIVE),
      deleted: false,
    });
    peers.speech.on(TRANSCRIBE).always({
      text: 'A red-haired mountain of a man.',
      language: 'en',
      languageProbability: 0.99,
      durationMs: 15_020,
    });
    peers.ingestion.on(RECORD).always({ transcriptionId: randomUUID() });
  });

  describe('a success, and the record that follows it', () => {
    rowFor('Transcriptions').each([
      TranscriptionSurface.ASK,
      TranscriptionSurface.TICKET_REPLY,
    ])(
      '%s: the words come back, and RecordTranscription arrives as a system call with every field',
      async (surface) => {
        const sub = randomUUID();

        const response = await transcribe({
          cookieHeader: member(sub),
          surface,
        });

        expect(response.status).toBe(200);
        expect(response.body.data).toEqual({
          text: 'A red-haired mountain of a man.',
          language: 'en',
          durationMs: 15_020,
        });
        const [sent] = peers.speech.calls(TRANSCRIBE);
        expect(Buffer.from(sent.request.audio as Uint8Array)).toEqual(
          RECORDING,
        );
        const [record] = await recorded();
        expect(record.request).toMatchObject({
          organizationId: ORGANIZATION,
          userId: sub,
          surface,
          durationMs: 15_020,
          language: 'en',
        });
        expect(record.request.transcriptionId).toMatch(UUID_V4_PATTERN);
        expect(record.metadata.is_system).toBe('true');
        expect(record.metadata.organization_id).toBe(ORGANIZATION);
      },
    );

    rowFor('Transcriptions').each(['speech-service', 'ingestion-service'])(
      'the call to %s is timed under its own name on /metrics',
      async (peer) => {
        expect((await transcribe()).status).toBe(200);
        await recorded();

        const scrape = await fetch(`${gateway.metricsUrl}/metrics`);
        expect(await scrape.text()).toMatch(
          new RegExp(
            `^grpc_client_duration_seconds_count\\{peer="${peer}",code="OK"\\} `,
            'mu',
          ),
        );
      },
    );
  });

  describe('who may dictate', () => {
    rowFor('Transcriptions')(
      'no session is 401, and speech-service is never dialed',
      async () => {
        const response = await transcribe({ cookieHeader: null });

        expect(response.status).toBe(401);
        expect(peers.speech.calls(TRANSCRIBE)).toEqual([]);
      },
    );

    rowFor('Transcriptions')(
      'a Super Admin with no tenant is 400, as every tenant route answers one, before dialing',
      async () => {
        const response = await transcribe({
          cookieHeader: cookie({
            sub: randomUUID(),
            organizationId: null,
            isSuperAdmin: true,
          }),
        });

        expect(response.status).toBe(400);
        expect(response.body.error).toBe(
          'This operation is scoped to a tenant; use the platform API!',
        );
        expect(peers.speech.calls(TRANSCRIBE)).toEqual([]);
      },
    );

    rowFor('Transcriptions')(
      'a member holding no permission code may dictate',
      async () => {
        expect((await transcribe()).status).toBe(200);
      },
    );
  });

  describe('the upload', () => {
    rowFor('Transcriptions')(
      'one byte over 1 MB is 413 AUDIO_TOO_LARGE',
      async () => {
        const response = await transcribe({
          audio: new Uint8Array(TRANSCRIPTION_MAX_BYTES + 1),
        });

        expect([response.status, response.body.details]).toEqual([
          413,
          { code: TranscriptionErrorCode.AUDIO_TOO_LARGE },
        ]);
        expect(peers.speech.calls(TRANSCRIBE)).toEqual([]);
      },
    );

    rowFor('Transcriptions')(
      'a video file is 415 AUDIO_TYPE_UNSUPPORTED',
      async () => {
        const response = await transcribe({ type: 'video/webm' });

        expect([response.status, response.body.details]).toEqual([
          415,
          { code: TranscriptionErrorCode.AUDIO_TYPE_UNSUPPORTED },
        ]);
        expect(peers.speech.calls(TRANSCRIBE)).toEqual([]);
      },
    );
  });

  describe("speech-service's refusals", () => {
    rowFor('Transcriptions').each([
      [
        'no speech',
        GrpcStatus.FAILED_PRECONDITION,
        'No speech was heard in the audio.',
        422,
        'No speech was heard!',
        TranscriptionErrorCode.NO_SPEECH,
      ],
      [
        'audio it could not read',
        GrpcStatus.INVALID_ARGUMENT,
        'The recording could not be read.',
        422,
        'The recording could not be read!',
        TranscriptionErrorCode.AUDIO_UNREADABLE,
      ],
      [
        'audio past 61 s',
        GrpcStatus.INVALID_ARGUMENT,
        'The audio is longer than 61 seconds.',
        422,
        'The audio is longer than 61 seconds!',
        TranscriptionErrorCode.AUDIO_UNREADABLE,
      ],
      [
        'a full queue',
        GrpcStatus.RESOURCE_EXHAUSTED,
        'One transcription is running and 4 are waiting.',
        503,
        'Voice transcription is busy. Try again in a moment!',
        TranscriptionErrorCode.TRANSCRIPTION_BUSY,
      ],
      [
        'a service that is down',
        GrpcStatus.UNAVAILABLE,
        'connect ECONNREFUSED',
        502,
        "The recording couldn't be transcribed!",
        TranscriptionErrorCode.TRANSCRIPTION_FAILED,
      ],
    ])(
      '%s: its status, its sentence and its code, and nothing is recorded',
      async (_case, code, details, status, error, errorCode) => {
        peers.speech.on(TRANSCRIBE).fail(code, details);

        const response = await transcribe();

        expect([
          response.status,
          response.body.error,
          response.body.details,
        ]).toEqual([status, error, { code: errorCode }]);
        // Nothing is recorded: give a stray write time to arrive first.
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(peers.ingestion.calls(RECORD)).toEqual([]);
      },
    );
  });

  rowFor('Transcriptions')(
    'six recordings a minute per person; the seventh is the throttler’s 429',
    async () => {
      const sub = randomUUID();

      for (let index = 0; index < 6; index += 1) {
        expect((await transcribe({ cookieHeader: member(sub) })).status).toBe(
          200,
        );
      }
      const seventh = await transcribe({ cookieHeader: member(sub) });

      expect(seventh.status).toBe(429);
      expect(seventh.body.error).toMatch(
        /^Too many requests\. Try again in .+!$/u,
      );
      expect(seventh.headers.get('retry-after')).not.toBeNull();
    },
  );
});
