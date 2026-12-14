import { of } from 'rxjs';
import { packRequestContext } from '@synapsedesk/grpc-proto';
import {
  createCachedLoader,
  createLoader,
  createLoaders,
} from './loaders.factory';

jest.mock('@synapsedesk/grpc-proto', () => {
  const actual = jest.requireActual<typeof import('@synapsedesk/grpc-proto')>(
    '@synapsedesk/grpc-proto',
  );
  return { ...actual, packRequestContext: jest.fn(actual.packRequestContext) };
});

describe('createLoaders: the caller each RPC carries', () => {
  const ingestion = () => {
    const listDocumentsByIds = jest.fn(() => of({ items: [] }));
    return { getService: () => ({ listDocumentsByIds }) };
  };
  const clients = () =>
    ({
      auth: { getService: () => ({}) },
      ingestion: ingestion(),
      cache: {},
    }) as never;
  const request = (user?: object) =>
    ({
      user,
      ip: '10.0.0.1',
      socket: {},
      headers: {},
      get: () => 'jest/1',
    }) as never;
  beforeEach(() => jest.mocked(packRequestContext).mockClear());

  it('**an anonymous request carries an empty, unprivileged caller**', async () => {
    await createLoaders(request(), clients()).documents.load('d-1');

    expect(packRequestContext).toHaveBeenCalledWith({
      sub: '',
      organizationId: null,
      isSuperAdmin: false,
      departmentIds: [],
      permissionCodes: [],
      isEmailVerified: false,
      ip: '',
      userAgent: '',
    });
  });

  it('**a signed-in request carries its own caller**', async () => {
    const user = {
      sub: 'u-1',
      organizationId: 'org-1',
      isSuperAdmin: false,
      departmentIds: ['d-1'],
      permissionCodes: ['document.read'],
      isEmailVerified: true,
    };

    await createLoaders(request(user), clients()).documents.load('d-1');

    expect(packRequestContext).toHaveBeenCalledWith(
      expect.objectContaining({ ...user, userAgent: 'jest/1' }),
    );
  });
});

describe('createLoader: one cache key per value', () => {
  it('**an object key is matched by content, and a number and its text are one key**', async () => {
    const batch = jest.fn((keys: readonly unknown[]) =>
      Promise.resolve(keys.map(() => 'v')),
    );
    const loader = createLoader<unknown, string>(batch);

    await Promise.all([
      loader.load({ a: 1 }),
      loader.load({ a: 1 }),
      loader.load(1),
      loader.load('1'),
    ]);

    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toHaveLength(2);
  });
});

describe('createCachedLoader: the edges', () => {
  type Row = { id: string };
  const cache = (hits: string[]) => ({
    mget: jest.fn((inputs: { scope: string }[]) =>
      Promise.resolve(
        inputs.map((input) => ({
          key: input.scope,
          value: hits.includes(input.scope) ? { id: input.scope } : null,
        })),
      ),
    ),
    msetEx: jest.fn(() => Promise.resolve()),
  });
  const build = (
    c: ReturnType<typeof cache>,
    fetch: (ids: string[]) => Promise<Row[]>,
    maxBatchSize?: number,
    tenant: string | null = 'org-1',
  ) =>
    createCachedLoader<Row>({
      cache: c as never,
      organizationId: () => tenant,
      scopeOf: (id) => id as never,
      ttlSeconds: 60,
      keyOf: (row) => row.id,
      fetch,
      maxBatchSize,
    });

  it('**an all-hit batch writes nothing back**', async () => {
    const c = cache(['a']);
    await build(c, () => Promise.resolve([])).load('a');

    expect(c.msetEx).not.toHaveBeenCalled();
  });

  it('**a fetched row nobody asked for is not cached**', async () => {
    const c = cache([]);
    await build(c, () => Promise.resolve([{ id: 'a' }, { id: 'stray' }])).load(
      'a',
    );

    expect(c.msetEx).toHaveBeenCalledWith(
      [{ key: 'a', value: { id: 'a' } }],
      60,
    );
  });

  it('**the batch size cap splits the fetch**', async () => {
    const fetch = jest.fn((ids: string[]) =>
      Promise.resolve(ids.map((id) => ({ id }))),
    );
    const loader = build(cache([]), fetch, 2, null);

    await Promise.all(['a', 'b', 'c'].map((id) => loader.load(id)));

    expect(fetch.mock.calls.map(([ids]) => ids)).toEqual([['a', 'b'], ['c']]);
  });
});
