import {
  setDefaultFetcher,
  usersControllerGetCurrentUserV1,
} from '@synapsedesk/api-client';

/** A gateway answering by `METHOD path` with a status, recording each call. */
function gateway(answers: Record<string, number>) {
  const calls: { key: string; credentials?: RequestCredentials }[] = [];
  globalThis.fetch = jest.fn((url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    calls.push({ key, credentials: init.credentials });
    const status = answers[key];
    if (status === undefined) throw new Error(`Unexpected call: ${key}`);
    return Promise.resolve(new Response('{}', { status }));
  }) as unknown as typeof fetch;
  return calls;
}

describe('the session fetcher', () => {
  it('is made once: running the module again hands back the same fetcher', () => {
    let first: unknown;
    let second: unknown;
    jest.isolateModules(() => {
      first =
        jest.requireActual<typeof import('./session')>(
          './session',
        ).sessionFetcher;
    });
    jest.isolateModules(() => {
      second =
        jest.requireActual<typeof import('./session')>(
          './session',
        ).sessionFetcher;
    });

    expect(second).toBe(first);
  });

  it('is every call’s default: a second, different one is refused', () => {
    jest.requireActual('./session');

    expect(() => setDefaultFetcher(jest.fn())).toThrow(
      'A different default fetcher is already set',
    );
  });

  it('sends calls to the gateway with the cookie jar', async () => {
    jest.requireActual('./session');
    const calls = gateway({ 'GET http://gateway.test/api/v1/users/me': 200 });

    await usersControllerGetCurrentUserV1();

    expect(calls).toEqual([
      {
        key: 'GET http://gateway.test/api/v1/users/me',
        credentials: 'include',
      },
    ]);
  });

  // The 401 is matched by name: `isolateModules` above loaded a second copy of
  // the client, whose `ApiError` is another class.
  it('tells every listener once when a refresh fails, and throws the 401', async () => {
    const { onSessionEnded } =
      jest.requireActual<typeof import('./session')>('./session');
    const ended = jest.fn();
    const unsubscribe = onSessionEnded(ended);
    gateway({
      'GET http://gateway.test/api/v1/users/me': 401,
      'POST http://gateway.test/api/v1/auth/refresh': 401,
    });

    await expect(usersControllerGetCurrentUserV1()).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
    });
    expect(ended).toHaveBeenCalledTimes(1);

    unsubscribe();
    await expect(usersControllerGetCurrentUserV1()).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
    });
    expect(ended).toHaveBeenCalledTimes(1);
  });
});
