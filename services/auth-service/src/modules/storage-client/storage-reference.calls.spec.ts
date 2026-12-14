import type { Metadata } from '@grpc/grpc-js';
import { Observable, of } from 'rxjs';
import type { CallerContext } from '@synapsedesk/contracts';
import { StoragePurpose, unpackCallerContext } from '@synapsedesk/grpc-proto';
import { StorageReferenceService } from './storage-reference.service';

describe('StorageReferenceService (auth): avatars', () => {
  const context = { sub: 'u-1', organizationId: 'org-1' } as CallerContext;
  const expiresAt = { seconds: 1772323200, nanos: 0 };
  const build = () => {
    const storage = {
      presignUpload: jest.fn<Observable<object>, [object, Metadata]>(() =>
        of({
          uploadUrl: 'https://up',
          uploadMethod: 'PUT',
          uploadHeaders: {},
          objectPath: 'p',
          expiresAt,
        }),
      ),
      confirmUpload: jest.fn<Observable<object>, [object, Metadata]>(() =>
        of({}),
      ),
      getSignedReadUrls: jest.fn<Observable<object>, [object, Metadata]>(() =>
        of({ urlsByPath: { p: 'https://read' } }),
      ),
    };
    const nats = { emit: jest.fn(() => of(undefined)) };
    const service = new StorageReferenceService(
      { getService: () => storage } as never,
      nats as never,
    );
    service.onModuleInit();
    return { service, storage, nats };
  };

  it('**presigns an avatar owned by its user, in the caller’s tenant**', async () => {
    const { service, storage } = build();

    await expect(
      service.presignAvatar(
        { contentType: 'image/png', sizeBytes: 9, fileName: 'me.png' },
        context,
      ),
    ).resolves.toEqual({
      uploadUrl: 'https://up',
      uploadMethod: 'PUT',
      uploadHeaders: {},
      objectPath: 'p',
      expiresAt: new Date('2026-03-01T00:00:00Z'),
    });
    expect(storage.presignUpload).toHaveBeenCalledWith(
      {
        purpose: StoragePurpose.STORAGE_PURPOSE_AVATAR,
        ownerId: 'u-1',
        contentType: 'image/png',
        sizeBytes: 9,
        originalFileName: 'me.png',
        secondaryOwnerId: '',
      },
      expect.anything(),
    );
    expect(
      unpackCallerContext(storage.presignUpload.mock.calls[0][1])
        .organizationId,
    ).toBe('org-1');
  });

  it('**confirms an upload only as an avatar**', async () => {
    const { service, storage } = build();

    await service.confirmAvatar('p', context);

    expect(storage.confirmUpload).toHaveBeenCalledWith(
      {
        objectPath: 'p',
        expectedPurposes: [StoragePurpose.STORAGE_PURPOSE_AVATAR],
      },
      expect.anything(),
    );
  });

  it('**resolves a user’s own avatar as that user in their tenant**, and nothing without a tenant', async () => {
    const { service, storage } = build();

    await expect(
      service.resolveOwnReadUrls(['p'], 'org-7', 'u-9'),
    ).resolves.toEqual({ p: 'https://read' });
    expect(
      unpackCallerContext(storage.getSignedReadUrls.mock.calls[0][1]),
    ).toMatchObject({
      sub: 'u-9',
      organizationId: 'org-7',
      isSuperAdmin: false,
    });

    await expect(
      service.resolveOwnReadUrls(['p'], null, 'u-9'),
    ).resolves.toEqual({});
    expect(storage.getSignedReadUrls).toHaveBeenCalledTimes(1);
  });

  it('announces a replaced avatar on NATS', () => {
    const { service, nats } = build();

    service.emitSuperseded(
      'organizations/org-1/avatars/a.png',
      'REPLACED' as never,
    );

    expect(nats.emit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        objectPath: 'organizations/org-1/avatars/a.png',
      }),
    );
  });
});
