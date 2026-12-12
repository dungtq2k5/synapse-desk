import type { Metadata } from '@grpc/grpc-js';
import { of } from 'rxjs';
import type { CallerContext } from '@synapsedesk/contracts';
import { StoragePurpose, unpackCallerContext } from '@synapsedesk/grpc-proto';
import { RagReferenceService } from './rag-client/rag-reference.service';
import { StorageReferenceService } from './storage-client/storage-reference.service';

const context = { sub: 'u-1', organizationId: 'org-1' } as CallerContext;
const expiresAt = { seconds: 1772323200, nanos: 0 };
const tenantOf = (mock: jest.Mock) =>
  unpackCallerContext(mock.mock.calls[0][1] as Metadata).organizationId;

describe('StorageReferenceService (ingestion)', () => {
  const build = (overrides: Record<string, unknown> = {}) => {
    const storage = {
      presignUpload: jest.fn(() =>
        of({
          uploadUrl: 'https://upload',
          uploadMethod: 'PUT',
          uploadHeaders: {},
          objectPath: 'organizations/org-1/doc.pdf',
          expiresAt,
        }),
      ),
      confirmUpload: jest.fn(() =>
        of({ sizeBytes: 9, contentType: 'application/pdf' }),
      ),
      getSignedReadUrls: jest.fn(() =>
        of({ urlsByPath: { p: 'https://read' }, expiresAt }),
      ),
      downloadObject: jest.fn(() => of({ data: new Uint8Array([104, 105]) })),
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

  it('**presigns a document’s file, owned by the document, in the caller’s tenant**', async () => {
    const { service, storage } = build();

    await expect(
      service.presignDocument(
        {
          documentId: 'doc-1',
          contentType: 'application/pdf',
          sizeBytes: 9,
          fileName: 'h.pdf',
        },
        context,
      ),
    ).resolves.toEqual({
      uploadUrl: 'https://upload',
      uploadMethod: 'PUT',
      uploadHeaders: {},
      objectPath: 'organizations/org-1/doc.pdf',
      expiresAt: new Date('2026-03-01T00:00:00Z'),
    });
    expect(storage.presignUpload).toHaveBeenCalledWith(
      {
        purpose: StoragePurpose.STORAGE_PURPOSE_DOCUMENT,
        ownerId: 'doc-1',
        secondaryOwnerId: '',
        contentType: 'application/pdf',
        sizeBytes: 9,
        originalFileName: 'h.pdf',
      },
      expect.anything(),
    );
    expect(tenantOf(storage.presignUpload)).toBe('org-1');
  });

  it('a presign with no expiry is refused naming the field', async () => {
    const { service } = build({
      presignUpload: () =>
        of({
          uploadUrl: 'u',
          uploadMethod: 'PUT',
          uploadHeaders: {},
          objectPath: 'p',
        }),
    });

    await expect(
      service.presignDocument(
        {
          documentId: 'doc-1',
          contentType: 'text/plain',
          sizeBytes: 1,
          fileName: 'a',
        },
        context,
      ),
    ).rejects.toThrow('expiresAt');
  });

  it('**confirms an upload only as a document**, answering what storage measured', async () => {
    const { service, storage } = build();

    await expect(service.confirmUpload('p', context)).resolves.toEqual({
      sizeBytes: 9,
      contentType: 'application/pdf',
    });
    expect(storage.confirmUpload).toHaveBeenCalledWith(
      {
        objectPath: 'p',
        expectedPurposes: [StoragePurpose.STORAGE_PURPOSE_DOCUMENT],
      },
      expect.anything(),
    );
  });

  it('**downloads as the system, in the document’s tenant**', async () => {
    const { service, storage } = build();

    await expect(service.downloadObject('p', 'org-7')).resolves.toEqual(
      Buffer.from('hi'),
    );
    expect(storage.downloadObject).toHaveBeenCalledWith(
      { objectPath: 'p' },
      expect.anything(),
    );
    const caller = unpackCallerContext(
      (storage.downloadObject.mock.calls[0] as unknown[])[1] as Metadata,
    );
    expect(caller).toMatchObject({ organizationId: 'org-7', isSystem: true });
  });

  it('reads one or many signed URLs', async () => {
    const { service } = build();

    await expect(service.resolveReadUrl('p', context)).resolves.toEqual({
      url: 'https://read',
      expiresAt: new Date('2026-03-01T00:00:00Z'),
    });
    await expect(service.resolveReadUrls(['p'], context)).resolves.toEqual({
      p: 'https://read',
    });
  });

  it('announces a superseded object on NATS', () => {
    const { service, nats } = build();

    service.emitSuperseded('organizations/org-1/doc.pdf', 'REPLACED' as never);

    expect(nats.emit).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ objectPath: 'organizations/org-1/doc.pdf' }),
    );
  });
});

describe('RagReferenceService', () => {
  it('**asks rag-service to judge two passages for an organization**', async () => {
    const judgeConflict = jest.fn(() => of({ conflicting: true }));
    const service = new RagReferenceService({
      getService: () => ({ judgeConflict }),
    } as never);
    service.onModuleInit();
    const first = { chunkId: 'a' } as never;
    const second = { chunkId: 'b' } as never;

    await expect(
      service.judgeConflict('org-1', first, second),
    ).resolves.toEqual({ conflicting: true });
    expect(judgeConflict).toHaveBeenCalledWith({
      organizationId: 'org-1',
      first,
      second,
    });
  });
});
