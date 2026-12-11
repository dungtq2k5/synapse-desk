import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { status } from '@grpc/grpc-js';
import {
  INGEST_MAX_REDIRECTS,
  RemoteSourceError,
  RemoteSourceFetcher,
} from './remote-source.fetcher';

const fetcherIn = (env: Record<string, string>) =>
  new RemoteSourceFetcher({
    get: (key: string) => env[key],
  } as unknown as ConfigService);

const answer = (statusCode: number, location?: string) => {
  const body = Object.assign(new PassThrough(), {
    statusCode,
    headers: location ? { location } : {},
  });
  const resume = jest.spyOn(body, 'resume');
  return { response: body as unknown as IncomingMessage, resume };
};

const refusal = async (attempt: Promise<unknown> | (() => unknown)) => {
  const error =
    typeof attempt === 'function'
      ? (() => {
          try {
            attempt();
            return null;
          } catch (thrown) {
            return thrown;
          }
        })()
      : await attempt.then(
          () => null,
          (thrown: unknown) => thrown,
        );
  expect(error).toBeInstanceOf(RemoteSourceError);
  const { code, message } = error as RemoteSourceError;
  return [code, message];
};

describe('RemoteSourceFetcher.judge', () => {
  const fetcher = fetcherIn({ NODE_ENV: 'production' });

  it('refuses a source that is not a URL, or not https', async () => {
    expect(await refusal(() => fetcher.judge('not a url'))).toEqual([
      status.INVALID_ARGUMENT,
      'The source is not a URL',
    ]);
    expect(await refusal(() => fetcher.judge('http://example.test/f'))).toEqual(
      [status.INVALID_ARGUMENT, 'Only https sources are fetched'],
    );
  });

  it('**refuses a private literal**, naming it, and passes a public one', async () => {
    const [code, message] = await refusal(() =>
      fetcher.judge('https://127.0.0.1/f'),
    );
    expect(code).toBe(status.INVALID_ARGUMENT);
    expect(message).toContain('127.0.0.1');
    expect(fetcher.judge('https://example.test/f').href).toBe(
      'https://example.test/f',
    );
  });

  it('lets a private literal through only with the hatch open in development', () => {
    expect(
      fetcherIn({
        NODE_ENV: 'development',
        INGEST_ALLOW_PRIVATE_SOURCES: 'true',
      }).judge('https://127.0.0.1/f').hostname,
    ).toBe('127.0.0.1');
  });
});

describe('RemoteSourceFetcher.open', () => {
  const fetcher = fetcherIn({ NODE_ENV: 'production' });
  afterEach(() => jest.restoreAllMocks());

  it('returns a 2xx answer as it is', async () => {
    const ok = answer(200);
    jest.spyOn(fetcher, 'requestHop').mockResolvedValueOnce(ok.response);

    await expect(fetcher.open(new URL('https://example.test/f'))).resolves.toBe(
      ok.response,
    );
  });

  it('**follows a relative redirect from where it is**, re-judged, and drains the hop', async () => {
    const moved = answer(302, '/elsewhere/f');
    const ok = answer(200);
    const hop = jest
      .spyOn(fetcher, 'requestHop')
      .mockResolvedValueOnce(moved.response)
      .mockResolvedValueOnce(ok.response);

    await fetcher.open(new URL('https://example.test/dir/f'));

    expect(hop.mock.calls.map(([url]) => url.href)).toEqual([
      'https://example.test/dir/f',
      'https://example.test/elsewhere/f',
    ]);
    expect(moved.resume).toHaveBeenCalled();
  });

  it(`**follows ${INGEST_MAX_REDIRECTS} redirects, and refuses the next one**`, async () => {
    const hop = jest.spyOn(fetcher, 'requestHop');
    for (let i = 0; i < INGEST_MAX_REDIRECTS; i++) {
      hop.mockResolvedValueOnce(
        answer(302, `https://example.test/${i}`).response,
      );
    }
    hop.mockResolvedValueOnce(answer(200).response);
    await expect(
      fetcher.open(new URL('https://example.test/f')),
    ).resolves.toBeDefined();

    hop.mockReset();
    for (let i = 0; i <= INGEST_MAX_REDIRECTS; i++) {
      hop.mockResolvedValueOnce(
        answer(302, `https://example.test/${i}`).response,
      );
    }
    expect(
      await refusal(fetcher.open(new URL('https://example.test/f'))),
    ).toEqual([
      status.FAILED_PRECONDITION,
      `The source redirected more than ${INGEST_MAX_REDIRECTS} times`,
    ]);
  });

  it.each([
    [404, undefined],
    [500, undefined],
    [302, undefined],
    [199, undefined],
  ])(
    '**refuses an answer of %i** (location %s), draining it',
    async (code, location) => {
      const failed = answer(code, location);
      jest.spyOn(fetcher, 'requestHop').mockResolvedValueOnce(failed.response);

      expect(
        await refusal(fetcher.open(new URL('https://example.test/f'))),
      ).toEqual([status.FAILED_PRECONDITION, `The source answered ${code}`]);
      expect(failed.resume).toHaveBeenCalled();
    },
  );

  it.each([300, 399])(
    '**follows a %i that names a location**',
    async (code) => {
      const hop = jest
        .spyOn(fetcher, 'requestHop')
        .mockResolvedValueOnce(
          answer(code, 'https://example.test/next').response,
        )
        .mockResolvedValueOnce(answer(200).response);

      await fetcher.open(new URL('https://example.test/f'));

      expect(hop).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [400, 'https://example.test/next'],
    [300, undefined],
  ])(
    '**refuses a %i**, location %s, rather than following or returning it',
    async (code, location) => {
      jest
        .spyOn(fetcher, 'requestHop')
        .mockResolvedValueOnce(answer(code, location).response);

      expect(
        await refusal(fetcher.open(new URL('https://example.test/f'))),
      ).toEqual([status.FAILED_PRECONDITION, `The source answered ${code}`]);
    },
  );
});
