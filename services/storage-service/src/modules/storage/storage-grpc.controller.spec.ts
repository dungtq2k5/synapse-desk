import { Metadata } from '@grpc/grpc-js';
import { packRequestContext } from '@synapsedesk/grpc-proto';
import type { CallerContext } from '@synapsedesk/contracts';
import type { StorageService } from './storage.service';
import { StorageGrpcController } from './storage-grpc.controller';

describe('StorageGrpcController', () => {
  const caller: CallerContext = {
    ip: '10.0.0.1',
    userAgent: 'jest',
    sub: 'u-1',
    organizationId: 'org-1',
    isSuperAdmin: false,
    departmentIds: [],
    permissionCodes: [],
    isEmailVerified: true,
  };
  const storage = {
    presignUpload: jest.fn().mockResolvedValue('presigned'),
    confirmUpload: jest.fn().mockResolvedValue('confirmed'),
    ingestFromUrl: jest.fn().mockResolvedValue('ingested'),
    deleteObjects: jest.fn().mockResolvedValue('deleted'),
    getSignedReadUrls: jest.fn().mockResolvedValue('signed'),
    sweepPendingUploads: jest.fn().mockResolvedValue('swept'),
    downloadObject: jest.fn().mockReturnValue('stream'),
  };
  const controller = new StorageGrpcController(
    storage as unknown as StorageService,
  );
  const metadata = packRequestContext(caller);

  it.each([
    ['presignUpload', 'presigned'],
    ['confirmUpload', 'confirmed'],
    ['ingestFromUrl', 'ingested'],
    ['deleteObjects', 'deleted'],
    ['getSignedReadUrls', 'signed'],
  ] as const)(
    '**%s passes the request on with the caller unpacked from the metadata**',
    async (method, answer) => {
      const request = { marker: method };

      await expect(
        (controller[method] as (r: unknown, m: Metadata) => Promise<unknown>)(
          request,
          metadata,
        ),
      ).resolves.toBe(answer);
      expect(storage[method]).toHaveBeenCalledWith(
        request,
        expect.objectContaining({ sub: 'u-1', organizationId: 'org-1' }),
      );
    },
  );

  it('**streams a download with the caller unpacked**', () => {
    const request = { objectPath: 'o/f.txt' };

    expect(controller.downloadObject(request, metadata)).toBe('stream');
    expect(storage.downloadObject).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ sub: 'u-1', organizationId: 'org-1' }),
    );
  });

  it('sweeps with the request alone: a system job, no caller', async () => {
    const request = { olderThanSeconds: 3600 };

    await expect(
      controller.sweepPendingUploads(request as never),
    ).resolves.toBe('swept');
    expect(storage.sweepPendingUploads).toHaveBeenCalledWith(request);
  });
});
