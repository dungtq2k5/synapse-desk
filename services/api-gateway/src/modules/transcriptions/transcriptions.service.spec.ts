import { HttpException, Logger } from '@nestjs/common';
import { status as GrpcStatus } from '@grpc/grpc-js';
import {
  RequestContext,
  TranscriptionErrorCode,
  TranscriptionSurface,
  UUID_V4_PATTERN,
} from '@synapsedesk/contracts';
import {
  backgroundWorkDone,
  NO_TENANT_MESSAGE,
} from '@synapsedesk/nest-common';
import { TranscriptionsService } from './transcriptions.service';

describe('TranscriptionsService', () => {
  const REPLY = {
    text: 'My desk is broken.',
    language: 'en',
    languageProbability: 0.99,
    durationMs: 15_020,
  };
  const CONTEXT = {
    sub: 'user-1',
    organizationId: 'org-1',
  } as RequestContext;
  const AUDIO = Buffer.from('audio');

  const speech = { transcribe: jest.fn() };
  const ledger = { record: jest.fn() };
  const inc = jest.fn();
  const service = new TranscriptionsService(
    speech as never,
    ledger as never,
    { transcriptionLedgerFailures: { inc } } as never,
  );
  const transcribe = (context = CONTEXT) =>
    service.transcribe(AUDIO, 'audio/webm', TranscriptionSurface.ASK, context);

  let logged: jest.SpyInstance;
  beforeEach(() => {
    speech.transcribe.mockResolvedValue(REPLY);
    ledger.record.mockResolvedValue({});
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => {
    logged.mockRestore();
    jest.clearAllMocks();
  });

  /** The refusal as the client sees it. */
  const refused = async (context?: RequestContext) => {
    const error: unknown = await transcribe(context).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(HttpException);
    const http = error as HttpException;
    return [http.getStatus(), http.message, http] as const;
  };

  it('**answers the words, and records them** with an id of its own', async () => {
    await expect(transcribe()).resolves.toEqual({
      text: 'My desk is broken.',
      language: 'en',
      durationMs: 15_020,
    });
    await backgroundWorkDone();

    expect(speech.transcribe).toHaveBeenCalledWith(
      { audio: AUDIO, contentType: 'audio/webm' },
      CONTEXT,
    );
    expect(ledger.record).toHaveBeenCalledWith({
      organizationId: 'org-1',
      userId: 'user-1',
      surface: TranscriptionSurface.ASK,
      durationMs: 15_020,
      language: 'en',
      transcriptionId: expect.stringMatching(UUID_V4_PATTERN) as string,
      occurredAt: expect.anything() as unknown,
    });
    expect(inc).not.toHaveBeenCalled();
    expect(logged).not.toHaveBeenCalled();
  });

  it('**a caller with no organization is refused before dialing**', async () => {
    const [status, message] = await refused({
      ...CONTEXT,
      organizationId: null,
    });

    expect([status, message]).toEqual([400, NO_TENANT_MESSAGE]);
    expect(speech.transcribe).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a full queue',
      { code: GrpcStatus.RESOURCE_EXHAUSTED, details: '2 are waiting' },
      503,
      'Voice transcription is busy. Try again in a moment',
      TranscriptionErrorCode.TRANSCRIPTION_BUSY,
      false,
    ],
    [
      'no speech',
      { code: GrpcStatus.FAILED_PRECONDITION, details: 'No voice' },
      422,
      'No speech was heard',
      TranscriptionErrorCode.NO_SPEECH,
      false,
    ],
    [
      'unreadable audio, in speech-service’s words',
      { code: GrpcStatus.INVALID_ARGUMENT, details: 'Longer than 61 seconds.' },
      422,
      'Longer than 61 seconds.',
      TranscriptionErrorCode.AUDIO_UNREADABLE,
      false,
    ],
    [
      'unreadable audio, with no words sent',
      { code: GrpcStatus.INVALID_ARGUMENT },
      422,
      'The recording could not be read',
      TranscriptionErrorCode.AUDIO_UNREADABLE,
      false,
    ],
    [
      'anything else, logged and never shown',
      new Error('connect ECONNREFUSED'),
      502,
      "The recording couldn't be transcribed",
      TranscriptionErrorCode.TRANSCRIPTION_FAILED,
      true,
    ],
  ])('**%s**', async (_, error, status, message, code, isLogged) => {
    speech.transcribe.mockRejectedValue(error);

    const [gotStatus, gotMessage, thrown] = await refused();

    expect([gotStatus, gotMessage]).toEqual([status, message]);
    expect(thrown).toMatchObject({ details: { code } });
    expect(ledger.record).not.toHaveBeenCalled();
    expect(logged.mock.calls).toEqual(
      isLogged
        ? [[expect.stringContaining('connect ECONNREFUSED') as string]]
        : [],
    );
  });

  it('**a language Whisper never detects is a failure**: logged, not answered or recorded', async () => {
    speech.transcribe.mockResolvedValue({ ...REPLY, language: 'xx' });

    const [status, message, thrown] = await refused();

    expect([status, message]).toEqual([
      502,
      "The recording couldn't be transcribed",
    ]);
    expect(thrown).toMatchObject({
      details: { code: TranscriptionErrorCode.TRANSCRIPTION_FAILED },
    });
    expect(ledger.record).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('"xx"'));
  });

  it('**a record that fails is counted and logged, and the words still come back**', async () => {
    ledger.record.mockRejectedValue(new Error('ledger down'));

    await expect(transcribe()).resolves.toMatchObject({
      text: 'My desk is broken.',
    });
    await backgroundWorkDone();

    expect(inc).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls).toEqual([
      [expect.stringMatching(/org-1.*ledger down/u)],
    ]);
  });
});
