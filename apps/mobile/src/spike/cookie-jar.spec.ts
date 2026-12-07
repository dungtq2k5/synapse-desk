import { runCookieJarSpike, type SpikeDeps } from './cookie-jar';

const GATEWAY = 'http://localhost:3000';

/** A gateway answering by `METHOD path`, with each answer's status in turn. */
function gateway(answers: Record<string, number[]>): SpikeDeps['fetch'] {
  return jest.fn((url: string, init?: RequestInit) => {
    const path = url.slice(`${GATEWAY}/api/v1`.length);
    const key = `${init?.method} ${path}${init?.credentials === 'omit' ? ' omit' : ''}`;
    const status = answers[key]?.shift();
    if (status === undefined) throw new Error(`Unexpected call: ${key}`);
    return Promise.resolve(
      new Response(JSON.stringify({ data: { requiresTwoFactor: false } }), {
        status,
      }),
    );
  }) as unknown as SpikeDeps['fetch'];
}

const healthy = () => ({
  'POST /auth/login': [200],
  'GET /users/me': [200, 200, 401],
  'GET /users/me omit': [401],
  'POST /auth/refresh': [200, 200, 401],
  'POST /auth/logout': [200],
});

describe('runCookieJarSpike', () => {
  it('passes all four legs when the jar carries, rotates and drops the cookies', async () => {
    const handshake = jest
      .fn()
      .mockResolvedValueOnce('ready')
      .mockResolvedValueOnce('refused');

    const results = await runCookieJarSpike(GATEWAY, 'a@b.test', 'pw', {
      fetch: gateway(healthy()),
      handshake,
    });

    expect(results.map(({ leg, ok }) => [leg, ok])).toEqual([
      ['1. the jar sends the cookies', true],
      ['2. a refresh rotates them', true],
      ['3. the socket handshake carries them', true],
      ['4. logout empties the jar', true],
    ]);
    expect(handshake).toHaveBeenCalledWith(`${GATEWAY}/ws`);
  });

  it('fails leg 1 when the session call passes without the jar, and stops there', async () => {
    const answers = { ...healthy(), 'GET /users/me omit': [200] };

    const results = await runCookieJarSpike(GATEWAY, 'a@b.test', 'pw', {
      fetch: gateway(answers),
      handshake: jest.fn(),
    });

    expect(results).toEqual([
      {
        leg: '1. the jar sends the cookies',
        ok: false,
        detail: '/users/me 200 with the jar, 200 without',
      },
    ]);
  });

  it('fails leg 2 when the second refresh is refused (an old token reused)', async () => {
    const answers = { ...healthy(), 'POST /auth/refresh': [200, 401] };

    const results = await runCookieJarSpike(GATEWAY, 'a@b.test', 'pw', {
      fetch: gateway(answers),
      handshake: jest.fn(),
    });

    expect(results.at(-1)).toEqual({
      leg: '2. a refresh rotates them',
      ok: false,
      detail: 'refresh 200, refresh 401, /users/me 200',
    });
  });

  it('fails leg 4 when the socket still says ready after logout', async () => {
    const results = await runCookieJarSpike(GATEWAY, 'a@b.test', 'pw', {
      fetch: gateway(healthy()),
      handshake: jest.fn().mockResolvedValue('ready'),
    });

    expect(results.at(-1)).toMatchObject({
      leg: '4. logout empties the jar',
      ok: false,
    });
  });
});
