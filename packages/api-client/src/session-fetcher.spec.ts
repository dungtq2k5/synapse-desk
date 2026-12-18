import { REFRESH_RETRY_DELAY_MS } from '@synapsedesk/contracts';
import { ApiError } from './api-error';
import { createSessionFetcher } from './session-fetcher';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/**
 * The factory's own rows: what a client other than the browser supplies. The
 * shared-refresh races are `browser-fetcher.spec.ts`'s, which runs them
 * through this factory.
 */
describe('createSessionFetcher', () => {
  const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>();
  const BASE = 'http://10.0.2.2:3000';

  beforeEach(() => {
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  it('sends every call, the refresh included, under its base URL with its credentials', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { statusCode: 401 }))
      .mockResolvedValueOnce(json(200, { success: true }))
      .mockResolvedValueOnce(json(200, { data: 'retried' }));
    const appFetch = createSessionFetcher({
      baseUrl: BASE,
      credentials: 'include',
      onSignedOut: jest.fn(),
    });

    await expect(
      appFetch('/api/v1/tickets', { method: 'GET' }),
    ).resolves.toEqual({ data: 'retried' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${BASE}/api/v1/tickets`,
      `${BASE}/api/v1/auth/refresh`,
      `${BASE}/api/v1/tickets`,
    ]);
    expect(fetchMock.mock.calls.map(([, init]) => init.credentials)).toEqual([
      'include',
      'include',
      'include',
    ]);
  });

  it('adds its headers to every call, the refresh included, unless the call sets its own', async () => {
    fetchMock
      .mockResolvedValueOnce(json(401, { statusCode: 401 }))
      .mockResolvedValueOnce(json(200, { success: true }))
      .mockResolvedValueOnce(json(200, { data: 'retried' }))
      .mockResolvedValueOnce(json(200, { data: 'own' }));
    const appFetch = createSessionFetcher({
      baseUrl: BASE,
      credentials: 'include',
      onSignedOut: jest.fn(),
      headers: { 'User-Agent': 'SynapseDesk app (Android 16; Pixel 8)' },
    });

    await appFetch('/api/v1/tickets', {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });
    await appFetch('/api/v1/tickets', {
      method: 'GET',
      headers: { 'user-agent': 'own' },
    });
    const sent = fetchMock.mock.calls.map(
      ([, init]) => new Headers(init.headers),
    );
    expect(sent.map((headers) => headers.get('user-agent'))).toEqual([
      'SynapseDesk app (Android 16; Pixel 8)',
      'SynapseDesk app (Android 16; Pixel 8)',
      'SynapseDesk app (Android 16; Pixel 8)',
      'own',
    ]);
    expect(sent[0].get('content-type')).toBe('application/json');
  });

  it('a failed refresh calls its own "go to sign-in", then throws the 401', async () => {
    fetchMock.mockResolvedValue(json(401, { statusCode: 401 }));
    const onSignedOut = jest.fn();
    const appFetch = createSessionFetcher({
      baseUrl: BASE,
      credentials: 'include',
      onSignedOut,
    });

    await expect(
      appFetch('/api/v1/tickets', { method: 'GET' }),
    ).rejects.toMatchObject({ status: 401 });
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  it('a sign-in leg’s 401 neither refreshes nor signs out', async () => {
    fetchMock.mockResolvedValueOnce(
      json(401, { message: 'Invalid credentials' }),
    );
    const onSignedOut = jest.fn();
    const appFetch = createSessionFetcher({
      baseUrl: BASE,
      credentials: 'include',
      onSignedOut,
    });

    await expect(
      appFetch('/api/v1/auth/login', { method: 'POST' }),
    ).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onSignedOut).not.toHaveBeenCalled();
  });

  it('two concurrent 401s share one refresh', async () => {
    let releaseRefresh!: () => void;
    fetchMock.mockImplementation((url) => {
      if (url.endsWith('/api/v1/auth/refresh')) {
        return new Promise((resolve) => {
          releaseRefresh = () => resolve(json(200, { success: true }));
        });
      }
      const retried =
        fetchMock.mock.calls.filter(([seen]) => seen === url).length > 1;
      return Promise.resolve(
        retried ? json(200, { url }) : json(401, { statusCode: 401 }),
      );
    });
    const appFetch = createSessionFetcher({
      baseUrl: BASE,
      credentials: 'include',
      onSignedOut: jest.fn(),
    });

    const first = appFetch('/api/v1/tickets', { method: 'GET' });
    const second = appFetch('/api/v1/users/me', { method: 'GET' });
    await new Promise((resolve) => setImmediate(resolve));
    releaseRefresh();

    await Promise.all([first, second]);
    expect(
      fetchMock.mock.calls.filter(([url]) => url.endsWith('/auth/refresh')),
    ).toHaveLength(1);
  });

  describe('a refresh that gets no answer', () => {
    const REFRESH = `${BASE}/api/v1/auth/refresh`;
    const refreshes = () =>
      fetchMock.mock.calls.filter(([url]) => url === REFRESH).length;
    const fetcher = (onSignedOut = jest.fn()) =>
      createSessionFetcher({
        baseUrl: BASE,
        credentials: 'include',
        onSignedOut,
      });

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('is tried once more after the retry delay, and its success retries the call', async () => {
      fetchMock
        .mockResolvedValueOnce(json(401, { statusCode: 401 }))
        .mockResolvedValueOnce(json(503, { statusCode: 503 }))
        .mockResolvedValueOnce(json(200, { success: true }))
        .mockResolvedValueOnce(json(200, { data: 'retried' }));
      const onSignedOut = jest.fn();

      const call = fetcher(onSignedOut)('/api/v1/tickets', { method: 'GET' });
      await jest.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS - 1);
      expect(refreshes()).toBe(1);
      await jest.advanceTimersByTimeAsync(1);

      await expect(call).resolves.toEqual({ data: 'retried' });
      expect(refreshes()).toBe(2);
      expect(onSignedOut).not.toHaveBeenCalled();
    });

    it.each([
      ['a 503', () => json(503, { statusCode: 503 }), 503],
      ['a 504', () => json(504, { statusCode: 504 }), 504],
      ['a 429', () => json(429, { statusCode: 429 }), 429],
    ])(
      'twice (%s): the call fails with that error, once retried, and the session stays',
      async (_, answer, status) => {
        fetchMock
          .mockResolvedValueOnce(json(401, { statusCode: 401 }))
          .mockResolvedValueOnce(answer())
          .mockResolvedValueOnce(answer());
        const onSignedOut = jest.fn();

        const call = fetcher(onSignedOut)('/api/v1/tickets', {
          method: 'GET',
        });
        const failed = expect(call).rejects.toMatchObject({ status });
        await jest.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS);
        await failed;
        await expect(call).rejects.toBeInstanceOf(ApiError);

        expect(refreshes()).toBe(2);
        expect(onSignedOut).not.toHaveBeenCalled();
      },
    );

    it('twice (a network error): the call fails with it, and the session stays', async () => {
      const offline = new TypeError('Network request failed');
      fetchMock
        .mockResolvedValueOnce(json(401, { statusCode: 401 }))
        .mockRejectedValueOnce(offline)
        .mockRejectedValueOnce(offline);
      const onSignedOut = jest.fn();

      const call = fetcher(onSignedOut)('/api/v1/tickets', { method: 'GET' });
      const failed = expect(call).rejects.toBe(offline);
      await jest.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS);
      await failed;

      expect(refreshes()).toBe(2);
      expect(onSignedOut).not.toHaveBeenCalled();
    });

    it('then a 401 on the retry: that is a refusal, and signs out', async () => {
      fetchMock
        .mockResolvedValueOnce(json(401, { statusCode: 401 }))
        .mockResolvedValueOnce(json(503, { statusCode: 503 }))
        .mockResolvedValueOnce(json(401, { statusCode: 401 }));
      const onSignedOut = jest.fn();

      const call = fetcher(onSignedOut)('/api/v1/tickets', { method: 'GET' });
      const failed = expect(call).rejects.toMatchObject({ status: 401 });
      await jest.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS);
      await failed;

      expect(onSignedOut).toHaveBeenCalledTimes(1);
    });

    it('any other answer (a 400) is not retried and does not sign out', async () => {
      fetchMock
        .mockResolvedValueOnce(json(401, { statusCode: 401 }))
        .mockResolvedValueOnce(json(400, { statusCode: 400 }));
      const onSignedOut = jest.fn();

      await expect(
        fetcher(onSignedOut)('/api/v1/tickets', { method: 'GET' }),
      ).rejects.toMatchObject({ status: 400 });

      expect(refreshes()).toBe(1);
      expect(onSignedOut).not.toHaveBeenCalled();
    });

    it('is shared, retry included, by every call waiting on it', async () => {
      let refreshed = false;
      let refreshAttempts = 0;
      fetchMock.mockImplementation((url) => {
        if (url === REFRESH) {
          refreshAttempts += 1;
          refreshed = refreshAttempts === 2;
          return Promise.resolve(
            refreshed ? json(200, { success: true }) : json(503, {}),
          );
        }
        return Promise.resolve(
          refreshed ? json(200, { url }) : json(401, { statusCode: 401 }),
        );
      });
      const shared = fetcher();

      const both = Promise.all([
        shared('/api/v1/tickets', { method: 'GET' }),
        shared('/api/v1/notifications', { method: 'GET' }),
      ]);
      await jest.advanceTimersByTimeAsync(REFRESH_RETRY_DELAY_MS);

      await expect(both).resolves.toEqual([
        { url: `${BASE}/api/v1/tickets` },
        { url: `${BASE}/api/v1/notifications` },
      ]);
      expect(refreshAttempts).toBe(2);
    });
  });
});
