import { status } from '@grpc/grpc-js';
import type { Metadata } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { NEVER, of, throwError } from 'rxjs';
import type { CallerContext } from '@synapsedesk/contracts';
import {
  INGEST_DEADLINE_MS,
  STORAGE_PATTERNS,
  SupersededReason,
} from '@synapsedesk/contracts';
import {
  DeleteObjectOutcome,
  StoragePurpose,
  unpackCallerContext,
} from '@synapsedesk/grpc-proto';
import { StorageReferenceService } from './storage-reference.service';

describe('StorageReferenceService', () => {
  const context = { sub: 'u-1', organizationId: 'org-1' } as CallerContext;
  const presigned = {
    uploadUrl: 'https://upload',
    uploadMethod: 'POST',
    uploadHeaders: { 'x-a': '1' },
    objectPath: 'organizations/org-1/a.png',
    expiresAt: { seconds: 1772323200, nanos: 0 },
  };
  const build = (overrides: Record<string, unknown> = {}) => {
    const storage = {
      presignUpload: jest.fn(() => of(presigned)),
      ingestFromUrl: jest.fn(() =>
        of({ objectPath: 'organizations/org-1/b.pdf' }),
      ),
      confirmUpload: jest.fn(() =>
        of({ objectPath: 'p', sizeBytes: 5, contentType: 'image/png' }),
      ),
      // As storage answers: the map, and when its URLs expire.
      getSignedReadUrls: jest.fn(() =>
        of({
          urlsByPath: { p: 'https://read' },
          expiresAt: { seconds: 1772323200, nanos: 0 },
        }),
      ),
      sweepPendingUploads: jest.fn(() => of({ deleted: 3 })),
      ...overrides,
    };
    const nats = { emit: jest.fn(() => of(undefined)) };
    const service = new StorageReferenceService(
      { getService: () => storage } as never,
      nats as never,
    );
    service.onModuleInit();
    return { service, storage, nats };
  };
  /** The tenant the call's metadata carries. */
  const tenantOf = (mock: jest.Mock) =>
    unpackCallerContext(mock.mock.calls[0][1] as Metadata).organizationId;
  const upload = { contentType: 'image/png', sizeBytes: 9, fileName: 'a.png' };

  it('**a file on a ticket is that ticket’s attachment, with its message beside it**', async () => {
    const { service, storage } = build();

    await expect(
      service.presignAttachment(
        { ...upload, ticketId: 't-1', messageId: 'm-1' },
        context,
      ),
    ).resolves.toEqual({
      uploadUrl: 'https://upload',
      uploadMethod: 'POST',
      uploadHeaders: { 'x-a': '1' },
      objectPath: 'organizations/org-1/a.png',
      expiresAt: new Date('2026-03-01T00:00:00Z'),
    });
    expect(storage.presignUpload).toHaveBeenCalledWith(
      {
        purpose: StoragePurpose.STORAGE_PURPOSE_TICKET_ATTACHMENT,
        ownerId: 't-1',
        secondaryOwnerId: 'm-1',
        contentType: 'image/png',
        sizeBytes: 9,
        originalFileName: 'a.png',
      },
      expect.anything(),
    );
    expect(tenantOf(storage.presignUpload)).toBe('org-1');
  });

  it('**a file before any ticket is the uploader’s opening file**', async () => {
    const { service, storage } = build();

    await service.presignAttachment(upload, context);

    expect(storage.presignUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: StoragePurpose.STORAGE_PURPOSE_TICKET_OPENING,
        ownerId: 'u-1',
        secondaryOwnerId: '',
      }),
      expect.anything(),
    );
  });

  it('**ingests from a URL for its owner**, with the byte cap', async () => {
    const { service, storage } = build();

    await expect(
      service.ingestAttachment(
        { ...upload, ticketId: 't-1', sourceUrl: 'https://src', maxBytes: 100 },
        context,
      ),
    ).resolves.toEqual({ objectPath: 'organizations/org-1/b.pdf' });
    expect(storage.ingestFromUrl).toHaveBeenCalledWith(
      {
        purpose: StoragePurpose.STORAGE_PURPOSE_TICKET_ATTACHMENT,
        ownerId: 't-1',
        secondaryOwnerId: '',
        contentType: 'image/png',
        sizeBytes: 9,
        originalFileName: 'a.png',
        sourceUrl: 'https://src',
        maxBytes: 100,
      },
      expect.anything(),
    );
  });

  it('**an ingest refusal keeps its code; any other failure is storage unavailable**', async () => {
    const failing = (code: number) =>
      build({
        ingestFromUrl: () =>
          throwError(() => Object.assign(new Error(`code ${code}`), { code })),
      }).service.ingestAttachment(
        { ...upload, sourceUrl: 'https://src', maxBytes: 1 },
        context,
      );

    await expect(failing(status.FAILED_PRECONDITION)).rejects.toMatchObject({
      error: { code: status.FAILED_PRECONDITION },
    });
    await expect(failing(status.DEADLINE_EXCEEDED)).rejects.toMatchObject({
      error: { code: status.DEADLINE_EXCEEDED },
    });
    await expect(failing(status.INTERNAL)).rejects.toMatchObject({
      error: { code: status.UNAVAILABLE },
    });
  });

  it('**an ingest that outlives its deadline says so**', () => {
    jest.useFakeTimers();
    try {
      const pending = build({
        ingestFromUrl: () => NEVER,
      }).service.ingestAttachment(
        { ...upload, sourceUrl: 'https://src', maxBytes: 1 },
        context,
      );
      const caught = pending.catch((error: unknown) => error);
      jest.advanceTimersByTime(INGEST_DEADLINE_MS + 1);

      return caught.then((error) => {
        expect(error).toBeInstanceOf(RpcException);
        expect((error as RpcException).getError()).toEqual({
          code: status.DEADLINE_EXCEEDED,
          message: `Ingest did not finish within ${INGEST_DEADLINE_MS} ms`,
        });
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('**an export’s file is presigned and confirmed as the system, in its tenant**', async () => {
    const { service, storage } = build();

    await expect(service.presignExport('e-1', 50, 'org-7')).resolves.toEqual({
      uploadUrl: 'https://upload',
      uploadMethod: 'POST',
      uploadHeaders: { 'x-a': '1' },
      objectPath: 'organizations/org-1/a.png',
      expiresAt: new Date('2026-03-01T00:00:00Z'),
    });
    await service.confirmExportUpload('organizations/org-7/e-1.csv', 'org-7');

    expect(storage.presignUpload).toHaveBeenCalledWith(
      {
        purpose: StoragePurpose.STORAGE_PURPOSE_EXPORT,
        ownerId: 'e-1',
        secondaryOwnerId: '',
        contentType: 'text/csv',
        sizeBytes: 50,
        originalFileName: 'analytics-e-1.csv',
      },
      expect.anything(),
    );
    expect(tenantOf(storage.presignUpload)).toBe('org-7');
    expect(storage.confirmUpload).toHaveBeenCalledWith(
      {
        objectPath: 'organizations/org-7/e-1.csv',
        expectedPurposes: [StoragePurpose.STORAGE_PURPOSE_EXPORT],
      },
      expect.anything(),
    );
    expect(tenantOf(storage.confirmUpload)).toBe('org-7');
  });

  it('**confirms an attachment only as a ticket file**, and answers what storage measured', async () => {
    const { service, storage } = build();

    await expect(service.confirmUpload('p', context)).resolves.toEqual({
      objectPath: 'p',
      sizeBytes: 5,
      contentType: 'image/png',
    });
    expect(storage.confirmUpload).toHaveBeenCalledWith(
      {
        objectPath: 'p',
        expectedPurposes: [
          StoragePurpose.STORAGE_PURPOSE_TICKET_ATTACHMENT,
          StoragePurpose.STORAGE_PURPOSE_TICKET_OPENING,
        ],
      },
      expect.anything(),
    );
  });

  it('an export’s link is its signed URL in its tenant, or none', async () => {
    const { service, storage } = build();

    await expect(service.resolveExportUrl('p', 'org-7')).resolves.toBe(
      'https://read',
    );
    expect(tenantOf(storage.getSignedReadUrls)).toBe('org-7');
    await expect(
      service.resolveExportUrl('other', 'org-7'),
    ).resolves.toBeNull();
  });

  it('sweeps stale uploads and answers how many went', async () => {
    const { service, storage } = build();

    await expect(service.sweepPendingUploads(3600)).resolves.toBe(3);
    expect(storage.sweepPendingUploads).toHaveBeenCalledWith({
      olderThanSeconds: 3600,
    });
  });

  it('**a presign with no expiry is refused naming the field**', async () => {
    const { service } = build({
      presignUpload: () => of({ ...presigned, expiresAt: undefined }),
    });

    await expect(service.presignAttachment(upload, context)).rejects.toThrow(
      'expiresAt',
    );
    await expect(service.presignExport('e-1', 1, 'org-7')).rejects.toThrow(
      'expiresAt',
    );
  });

  it('downloads an object’s bytes, and reads one signed URL', async () => {
    const { service } = build({
      downloadObject: () => of({ data: new Uint8Array([104, 105]) }),
      getSignedReadUrls: () =>
        of({
          urlsByPath: { p: 'https://read' },
          expiresAt: presigned.expiresAt,
        }),
    });

    await expect(service.downloadObject('p', context)).resolves.toEqual(
      Buffer.from('hi'),
    );
    await expect(service.resolveReadUrl('p', context)).resolves.toEqual({
      url: 'https://read',
      expiresAt: new Date('2026-03-01T00:00:00Z'),
    });
  });

  it('announces a superseded object on NATS', () => {
    const { service, nats } = build();

    service.emitSuperseded('organizations/org-1/a.png', 'REPLACED' as never);

    expect(nats.emit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ objectPath: 'organizations/org-1/a.png' }),
    );
  });

  it('**an ingest refusal says storage’s own words**, without the gRPC prefix', () => {
    const refused = Object.assign(
      new Error('9 FAILED_PRECONDITION: The source answered 404'),
      { code: status.FAILED_PRECONDITION, details: 'The source answered 404' },
    );

    expect(StorageReferenceService.asIngestError(refused).getError()).toEqual({
      code: status.FAILED_PRECONDITION,
      message: 'The source answered 404!',
    });
  });

  it('**an export’s link is checked to exist**: a gone file is no link, not a dead one', async () => {
    const { service, storage } = build({
      getSignedReadUrls: jest.fn(() =>
        of({ urlsByPath: {}, expiresAt: { seconds: 1772323200, nanos: 0 } }),
      ),
    });

    await expect(
      service.resolveExportUrl('organizations/org-1/exports/x.csv', 'org-1'),
    ).resolves.toBeNull();
    expect(storage.getSignedReadUrls).toHaveBeenCalledWith(
      {
        objectPaths: ['organizations/org-1/exports/x.csv'],
        requireExisting: true,
      },
      expect.anything(),
    );
  });

  it('**names the files a delete left gone**: deleted or never there, not the failed ones', async () => {
    const deleteObjects = jest.fn(() =>
      of({
        results: [
          {
            objectPath: 'deleted',
            outcome: DeleteObjectOutcome.DELETE_OBJECT_OUTCOME_DELETED,
          },
          {
            objectPath: 'already-gone',
            outcome: DeleteObjectOutcome.DELETE_OBJECT_OUTCOME_ALREADY_GONE,
          },
          {
            objectPath: 'failed',
            outcome: DeleteObjectOutcome.DELETE_OBJECT_OUTCOME_FAILED,
          },
        ],
      }),
    );
    const { service } = build({ deleteObjects });
    const paths = ['deleted', 'already-gone', 'failed'];

    await expect(service.deleteObjects(paths, context)).resolves.toEqual(
      new Set(['deleted', 'already-gone']),
    );
    expect(deleteObjects).toHaveBeenCalledWith(
      { objectPaths: paths },
      expect.anything(),
    );
    expect(tenantOf(deleteObjects)).toBe('org-1');
  });

  it('**a download hands over the whole file, its chunks joined**', async () => {
    const { service } = build({
      downloadObject: jest.fn(() =>
        of({ data: Buffer.from('ab') }, { data: Buffer.from('c') }),
      ),
    });

    await expect(service.downloadObject('p', context)).resolves.toEqual(
      Buffer.from('abc'),
    );
  });

  it('**announces a file that was replaced or removed**, for storage to delete', () => {
    const { service, nats } = build();

    service.emitSuperseded(
      presigned.objectPath,
      SupersededReason.RECORD_DELETED,
    );

    expect(nats.emit).toHaveBeenCalledWith(
      STORAGE_PATTERNS.objectSuperseded,
      expect.objectContaining({
        objectPath: presigned.objectPath,
        reason: SupersededReason.RECORD_DELETED,
      }),
    );
  });
});
