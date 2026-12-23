import { HttpException } from '@nestjs/common';
import { Readable } from 'node:stream';
import { lastValueFrom, of } from 'rxjs';
import {
  TRANSCRIPTION_MAX_BYTES,
  TranscriptionErrorCode,
} from '@synapsedesk/contracts';
import { AudioUploadInterceptor, baseType } from './audio-upload.interceptor';

describe('baseType', () => {
  it.each([
    ['audio/webm;codecs=opus', 'audio/webm'],
    [' Audio/WebM ; codecs=opus', 'audio/webm'],
    ['audio/mp4', 'audio/mp4'],
    [undefined, ''],
  ])('%j is %j', (contentType, base) => {
    expect(baseType(contentType)).toBe(base);
  });
});

/** Rows go through multer itself, over a request held in memory. */
describe('AudioUploadInterceptor', () => {
  const audio = (bytes = 5, type = 'audio/webm;codecs=opus') =>
    new File([new Uint8Array(bytes)], 'recording.webm', { type });

  type Upload = {
    headers: Record<string, string>;
    file?: Express.Multer.File;
    body?: Record<string, string>;
  };

  const requestOf = (body: Buffer, type?: string) =>
    Object.assign(Readable.from([body]), {
      headers: {
        ...(type && { 'content-type': type }),
        'content-length': String(body.length),
      },
    }) as Readable & Upload;

  const form = async (fields: [string, string | File][]) => {
    const data = new FormData();
    for (const [name, value] of fields) data.append(name, value);
    const encoded = new Response(data);
    return requestOf(
      Buffer.from(await encoded.arrayBuffer()),
      encoded.headers.get('content-type') ?? undefined,
    );
  };

  const handle = jest.fn(() => of('handled'));
  afterEach(() => {
    jest.clearAllMocks();
  });

  const intercept = async (request: Upload) =>
    lastValueFrom(
      await new AudioUploadInterceptor().intercept(
        {
          switchToHttp: () => ({
            getRequest: () => request,
            getResponse: () => ({}),
          }),
        } as never,
        { handle },
      ),
    );

  const refused = async (request: Upload) => {
    const error: unknown = await intercept(request).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(HttpException);
    expect(handle).not.toHaveBeenCalled();
    const http = error as HttpException;
    const { details } = http as { details?: { code?: string } };
    return [http.getStatus(), http.message, details?.code];
  };

  it('**holds a recording of exactly the cap in memory**, with its surface', async () => {
    const request = await form([
      ['surface', 'ASK'],
      ['audio', audio(TRANSCRIPTION_MAX_BYTES)],
    ]);

    await expect(intercept(request)).resolves.toBe('handled');
    expect(request.file?.buffer).toHaveLength(TRANSCRIPTION_MAX_BYTES);
    expect(request.body).toMatchObject({ surface: 'ASK' });
  });

  it('**one byte over is 413**', async () => {
    const request = await form([['audio', audio(TRANSCRIPTION_MAX_BYTES + 1)]]);

    await expect(refused(request)).resolves.toEqual([
      413,
      'The recording is over 1 MB',
      TranscriptionErrorCode.AUDIO_TOO_LARGE,
    ]);
  });

  it('**another type is 415**, and says which', async () => {
    await expect(
      refused(await form([['audio', audio(5, 'video/webm;codecs=vp9')]])),
    ).resolves.toEqual([
      415,
      "A recording of type 'video/webm' can't be transcribed",
      TranscriptionErrorCode.AUDIO_TYPE_UNSUPPORTED,
    ]);
  });

  it.each([['application/json'], [undefined]])(
    '**a body sent as %s is 415**, unread',
    async (type) => {
      await expect(
        refused(requestOf(Buffer.from('{}'), type)),
      ).resolves.toEqual([
        415,
        'Send the recording as multipart/form-data',
        TranscriptionErrorCode.AUDIO_TYPE_UNSUPPORTED,
      ]);
    },
  );

  it('**no file is 400**, and names the field', async () => {
    await expect(refused(await form([['surface', 'ASK']]))).resolves.toEqual([
      400,
      "Send the recording in the 'audio' field",
      undefined,
    ]);
  });

  it.each<[string, [string, string | File][]]>([
    [
      'a second recording',
      [
        ['audio', audio()],
        ['audio', audio()],
      ],
    ],
    ['a recording in another field', [['voice', audio()]]],
    [
      'a second field',
      [
        ['surface', 'ASK'],
        ['note', 'x'],
      ],
    ],
    ['a long field', [['surface', 'x'.repeat(65)]]],
  ])('**%s is 400**', async (_, fields) => {
    await expect(refused(await form(fields))).resolves.toEqual([
      400,
      "Send one recording in the 'audio' field and the surface in 'surface'",
      undefined,
    ]);
  });

  it('**a body that isn’t the multipart it claims to be is 400**', async () => {
    await expect(
      refused(
        requestOf(Buffer.from('not a form'), 'multipart/form-data; boundary=x'),
      ),
    ).resolves.toEqual([400, 'The upload could not be read', undefined]);
  });
});
