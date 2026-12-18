import {
  setDefaultFetcher,
  usersControllerGetCurrentUserV1,
} from '@synapsedesk/api-client';
import { Platform } from 'react-native';

/**
 * A gateway answering by `METHOD path` with a status, or with no answer at
 * all (`'network'`), recording each call.
 */
function gateway(answers: Record<string, number | 'network'>) {
  const calls: {
    key: string;
    credentials?: RequestCredentials;
    userAgent?: string | null;
  }[] = [];
  globalThis.fetch = jest.fn((url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    calls.push({
      key,
      credentials: init.credentials,
      userAgent: new Headers(init.headers).get('user-agent'),
    });
    const status = answers[key];
    if (status === undefined) throw new Error(`Unexpected call: ${key}`);
    if (status === 'network') {
      return Promise.reject(new TypeError('Network request failed'));
    }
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

  it('sends calls to the gateway with the cookie jar, naming Android', async () => {
    jest.requireActual('./session');
    const calls = gateway({ 'GET http://gateway.test/api/v1/users/me': 200 });

    await usersControllerGetCurrentUserV1();

    expect(calls).toEqual([
      {
        key: 'GET http://gateway.test/api/v1/users/me',
        credentials: 'include',
        userAgent: expect.stringMatching(/^SynapseDesk app \(Android/),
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

describe('the session fetcher, when a refresh gets no answer', () => {
  // The fetcher tries the refresh again once, a second later; neither try is
  // a refusal, so the session stays and the call fails with what happened.
  it.each([
    ['a 503', 503, { name: 'ApiError', status: 503 }],
    ['a network error', 'network' as const, { name: 'TypeError' }],
  ])(
    'keeps the session on %s: no listener told, the call failing with it',
    async (_, answer, failure) => {
      const { onSessionEnded } =
        jest.requireActual<typeof import('./session')>('./session');
      const ended = jest.fn();
      const unsubscribe = onSessionEnded(ended);
      const calls = gateway({
        'GET http://gateway.test/api/v1/users/me': 401,
        'POST http://gateway.test/api/v1/auth/refresh': answer,
      });

      await expect(usersControllerGetCurrentUserV1()).rejects.toMatchObject(
        failure,
      );
      expect(ended).not.toHaveBeenCalled();
      expect(
        calls.filter(({ key }) => key.endsWith('/auth/refresh')),
      ).toHaveLength(2);
      unsubscribe();
    },
  );
});

describe('userAgent and deviceName', () => {
  const constants = jest.spyOn(Platform, 'constants', 'get');
  afterAll(() => constants.mockRestore());
  const { userAgent, deviceName } =
    jest.requireActual<typeof import('./session')>('./session');

  it('names Android, its release and the phone’s model', () => {
    constants.mockReturnValue({
      ...Platform.constants,
      Release: '16',
      Model: 'Pixel 8',
    });
    expect(userAgent()).toBe('SynapseDesk app (Android 16; Pixel 8)');
  });

  it('names no model the phone reports as anything but text', () => {
    constants.mockReturnValue({
      ...Platform.constants,
      // Typed as text, though Android's bridge promises nothing.
      Release: 16 as never,
      Model: { name: 'Pixel 8' } as never,
    });
    expect(userAgent()).toBe('SynapseDesk app (Android)');
  });

  it('reads an empty release or model as missing', () => {
    constants.mockReturnValue({
      ...Platform.constants,
      Release: '',
      Model: '',
    });
    expect(userAgent()).toBe('SynapseDesk app (Android)');
    expect(deviceName()).toBe('SynapseDesk app on Android');
  });

  it('still names Android when the phone says nothing more', () => {
    constants.mockReturnValue({
      ...Platform.constants,
      Release: '',
      Model: undefined,
    });
    expect(userAgent()).toBe('SynapseDesk app (Android)');
  });

  it('names the phone’s model in the device’s label, or Android when it has none', () => {
    constants.mockReturnValue({ ...Platform.constants, Model: 'Pixel 8' });
    expect(deviceName()).toBe('SynapseDesk app on Pixel 8');
    constants.mockReturnValue({ ...Platform.constants, Model: '' });
    expect(deviceName()).toBe('SynapseDesk app on Android');
  });
});
