import { Logger } from '@nestjs/common';
import type { CallerContext } from '@synapsedesk/contracts';
import { EMPTY, type Observable, of, throwError } from 'rxjs';
import type {
  GetSignedReadUrlsResponse,
  StorageServiceClient,
} from './generated/synapsedesk/storage/storage';
import { toProtoTimestamp } from './mappers';
import {
  downloadStorageObject,
  resolveReadUrl,
  resolveReadUrls,
} from './storage-client';

describe('resolveReadUrl', () => {
  const PATH = 'organizations/o/documents/d/f.pdf';
  const ADVERTISED = new Date('2030-01-01T00:14:00.000Z');
  const context = { sub: 'u', organizationId: 'o' } as CallerContext;

  const storage = (answer: () => Observable<GetSignedReadUrlsResponse>) =>
    ({
      getSignedReadUrls: jest.fn(answer),
    }) as unknown as StorageServiceClient;

  const answering = (response: GetSignedReadUrlsResponse) =>
    storage(() => of(response));

  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it('**passes storage’s advertised expiry on as it is**', async () => {
    const signed = await resolveReadUrl(
      answering({
        urlsByPath: { [PATH]: 'https://signed/f' },
        expiresAt: toProtoTimestamp(ADVERTISED),
      }),
      PATH,
      context,
    );

    expect(signed).toEqual({ url: 'https://signed/f', expiresAt: ADVERTISED });
  });

  it('answers null for an object storage no longer has', async () => {
    const signed = await resolveReadUrl(
      answering({ urlsByPath: {}, expiresAt: toProtoTimestamp(ADVERTISED) }),
      PATH,
      context,
    );

    expect(signed).toBeNull();
  });

  it('answers null, logged, when storage cannot be reached', async () => {
    const signed = await resolveReadUrl(
      storage(() => throwError(() => new Error('UNAVAILABLE'))),
      PATH,
      context,
    );

    expect(signed).toBeNull();
    expect(Logger.prototype.error).toHaveBeenCalledWith(
      expect.stringContaining('UNAVAILABLE'),
    );
  });

  it('**throws on a response without the expiry**, rather than inventing one', async () => {
    await expect(
      resolveReadUrl(
        answering({
          urlsByPath: { [PATH]: 'https://signed/f' },
          expiresAt: undefined,
        }),
        PATH,
        context,
      ),
    ).rejects.toThrow('expiresAt');
  });
});

describe('resolveReadUrls', () => {
  const context = { sub: 'u', organizationId: 'o' } as CallerContext;

  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it('answers an empty map, logged, when storage cannot be reached, and asks nothing for no paths', async () => {
    const getSignedReadUrls = jest.fn(() =>
      throwError(() => new Error('UNAVAILABLE')),
    );
    const storage = { getSignedReadUrls } as unknown as StorageServiceClient;

    await expect(resolveReadUrls(storage, ['a'], context)).resolves.toEqual({});
    await expect(resolveReadUrls(storage, [''], context)).resolves.toEqual({});
    expect(getSignedReadUrls).toHaveBeenCalledTimes(1);
  });
});

describe('downloadStorageObject', () => {
  const context = { sub: 'u', organizationId: 'o' } as CallerContext;
  const storage = (stream: () => Observable<{ data: Uint8Array }>) =>
    ({ downloadObject: jest.fn(stream) }) as unknown as StorageServiceClient;

  it('joins the streamed chunks', async () => {
    const bytes = await downloadStorageObject(
      storage(() =>
        of({ data: Buffer.from('ab') }, { data: Buffer.from('cd') }),
      ),
      'organizations/o/f.txt',
      context,
    );

    expect(bytes.toString()).toBe('abcd');
  });

  it('**an empty read is a missing object**, NOT_FOUND naming the path', async () => {
    await expect(
      downloadStorageObject(
        storage(() => EMPTY),
        'organizations/o/f.txt',
        context,
      ),
    ).rejects.toMatchObject({
      error: expect.objectContaining({
        code: 5,
        message: expect.stringContaining('organizations/o/f.txt'),
      }),
    });
  });
});

describe('what the storage reads ask for', () => {
  const context = { sub: 'u', organizationId: 'o' } as CallerContext;
  beforeEach(() =>
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {}),
  );
  afterEach(() => jest.restoreAllMocks());

  it('**resolveReadUrl asks for exactly its path, checked to exist**, and reads a response with no map as no URL', async () => {
    const getSignedReadUrls = jest.fn(() =>
      of({} as GetSignedReadUrlsResponse),
    );
    const storage = { getSignedReadUrls } as unknown as StorageServiceClient;

    await expect(
      resolveReadUrl(storage, 'a/b.pdf', context),
    ).resolves.toBeNull();
    expect(getSignedReadUrls).toHaveBeenCalledWith(
      { objectPaths: ['a/b.pdf'], requireExisting: true },
      expect.anything(),
    );
  });

  it('**resolveReadUrls asks for the non-empty paths only, unchecked**, and reads no map as none', async () => {
    const getSignedReadUrls = jest.fn(() =>
      of({} as GetSignedReadUrlsResponse),
    );
    const storage = { getSignedReadUrls } as unknown as StorageServiceClient;

    await expect(
      resolveReadUrls(storage, ['a', '', 'b'], context),
    ).resolves.toEqual({});
    expect(getSignedReadUrls).toHaveBeenCalledWith(
      { objectPaths: ['a', 'b'], requireExisting: false },
      expect.anything(),
    );
  });

  it('downloadStorageObject asks for its path, and skips an empty chunk', async () => {
    const downloadObject = jest.fn(() =>
      of(
        { data: Buffer.from('ab') },
        { data: new Uint8Array() },
        {} as { data: Uint8Array },
        { data: Buffer.from('cd') },
      ),
    );
    const storage = { downloadObject } as unknown as StorageServiceClient;

    const bytes = await downloadStorageObject(storage, 'o/f.txt', context);

    expect(bytes.toString()).toBe('abcd');
    expect(downloadObject).toHaveBeenCalledWith(
      { objectPath: 'o/f.txt' },
      expect.anything(),
    );
  });
});
