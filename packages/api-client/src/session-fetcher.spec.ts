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
});
