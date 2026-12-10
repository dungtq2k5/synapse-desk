/**
 * The default fetcher. Each row loads the module afresh: the default is module
 * state, set once, and a row's default must not leak into the next.
 */
describe('customFetch’s default fetcher', () => {
  const load = () => {
    let loaded!: typeof import('./fetcher');
    jest.isolateModules(() => {
      loaded = jest.requireActual<typeof import('./fetcher')>('./fetcher');
    });
    return loaded;
  };

  beforeEach(() => {
    globalThis.fetch = jest.fn(() =>
      Promise.resolve(
        new Response('"from the browser fetcher"', { status: 200 }),
      ),
    );
  });

  it('is the browser fetcher when none was set', async () => {
    const { customFetch } = load();

    await expect(customFetch('/api/v1/tickets')).resolves.toBe(
      'from the browser fetcher',
    );
  });

  it('is the one set at startup, once set', async () => {
    const { customFetch, setDefaultFetcher } = load();
    const appFetch = jest.fn(() => Promise.resolve('from the app'));
    setDefaultFetcher(appFetch as never);

    await expect(
      customFetch('/api/v1/tickets', { method: 'GET' }),
    ).resolves.toBe('from the app');
    expect(appFetch).toHaveBeenCalledWith('/api/v1/tickets', { method: 'GET' });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('loses to a per-call fetcher', async () => {
    const { customFetch, setDefaultFetcher } = load();
    setDefaultFetcher((() => Promise.resolve('from the app')) as never);
    const perCall = jest.fn(() => Promise.resolve('per call'));

    await expect(
      customFetch('/api/v1/tickets', { fetcher: perCall as never }),
    ).resolves.toBe('per call');
  });

  it('refuses a different fetcher once one is set', () => {
    const { setDefaultFetcher } = load();
    setDefaultFetcher((() => Promise.resolve(null)) as never);

    expect(() =>
      setDefaultFetcher((() => Promise.resolve(null)) as never),
    ).toThrow('already set');
  });

  it('takes the same fetcher again as a no-op, as a re-run startup does', async () => {
    const { customFetch, setDefaultFetcher } = load();
    const appFetch = jest.fn(() => Promise.resolve('from the app'));
    setDefaultFetcher(appFetch as never);

    expect(() => setDefaultFetcher(appFetch as never)).not.toThrow();
    await expect(customFetch('/api/v1/tickets')).resolves.toBe('from the app');
  });
});
