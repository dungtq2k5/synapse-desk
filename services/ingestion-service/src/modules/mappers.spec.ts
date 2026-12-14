import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import type { CallerContext } from '@synapsedesk/contracts';
import {
  DocumentFileType,
  DocumentFlagResolution,
  DocumentFlagSeverity,
  DocumentFlagType,
  DocumentStatus,
  IngestionErrorCode,
  IngestionJobStatus,
  IngestionStage,
  IngestionWaitingReason,
} from '@synapsedesk/grpc-proto';
import { documentVisibility } from '../common/document-visibility';
import {
  asConcurrentIngestion,
  ONE_LIVE_JOB_INDEX,
} from '../common/live-ingestion-job';
import {
  setStatusUnlessLive,
  WITHOUT_LIVE_VERSION,
} from '../common/live-version';
import { toDocumentFlagResponse } from './document-flags/document-flag.mapper';
import {
  toDocumentChunkResponse,
  toDocumentResponse,
} from './documents/document.mapper';
import { storedBytes } from './documents/stored-bytes';
import { toIngestionJobResponse } from './ingestion-jobs/ingestion-job.mapper';
import {
  toKnowledgeArticleBlockResponse,
  toKnowledgeArticleResponse,
} from './knowledge-articles/knowledge-article.mapper';

const T1 = new Date('2026-03-01T00:00:00Z');
const T2 = new Date('2026-03-02T00:00:00Z');
const at = (date: Date) => ({ seconds: date.getTime() / 1000, nanos: 0 });

describe('the ingestion mappers', () => {
  const document = {
    id: 'doc-1',
    organizationId: 'org-1',
    createdById: 'u-1',
    title: 'Handbook',
    fileUrl: 'organizations/org-1/h.pdf',
    fileType: 'pdf',
    ocrLanguages: ['eng'],
    fileSizeBytes: BigInt(2048),
    isOrganizationWide: false,
    status: 'PENDING',
    createdAt: T1,
    updatedAt: T2,
    deletedAt: null,
    deletedById: null,
  };

  it('**carries every field of a document, its latest job and its scope**', () => {
    expect(
      toDocumentResponse(
        {
          ...document,
          ingestionJobs: [
            {
              status: 'QUEUED',
              waitingReason: 'AI_ALLOWANCE',
              errorCode: 'TOO_LONG',
            },
          ],
        } as never,
        ['d-1'],
        7,
      ),
    ).toEqual({
      id: 'doc-1',
      organizationId: 'org-1',
      createdById: 'u-1',
      title: 'Handbook',
      fileUrl: 'organizations/org-1/h.pdf',
      fileType: DocumentFileType.DOCUMENT_FILE_TYPE_PDF,
      ocrLanguages: ['eng'],
      fileSizeBytes: 2048,
      isOrganizationWide: false,
      status: DocumentStatus.DOCUMENT_STATUS_PENDING,
      departmentIds: ['d-1'],
      chunkCount: 7,
      createdAt: at(T1),
      updatedAt: at(T2),
      deletedAt: undefined,
      deletedById: undefined,
      latestJob: {
        status: IngestionJobStatus.INGESTION_JOB_STATUS_QUEUED,
        waitingReason:
          IngestionWaitingReason.INGESTION_WAITING_REASON_AI_ALLOWANCE,
        errorCode: IngestionErrorCode.INGESTION_ERROR_CODE_TOO_LONG,
      },
    });
  });

  it('a document with no job has no latest job; a deleted one says who', () => {
    expect(
      toDocumentResponse(document as never, [], 0).latestJob,
    ).toBeUndefined();
    expect(
      toDocumentResponse(
        {
          ...document,
          ingestionJobs: [],
          deletedAt: T2,
          deletedById: 'u-2',
        } as never,
        [],
        0,
      ),
    ).toMatchObject({
      latestJob: undefined,
      deletedAt: at(T2),
      deletedById: 'u-2',
    });
  });

  it('carries a chunk, with an absent page and point as absent', () => {
    const chunk = {
      id: 'c-1',
      documentId: 'doc-1',
      chunkIndex: 3,
      contentText: 'Text',
      pageNumber: 2,
      tokenCount: 40,
      vectorPointId: 'v-1',
      createdAt: T1,
    };

    expect(toDocumentChunkResponse(chunk as never)).toEqual({
      ...chunk,
      createdAt: at(T1),
    });
    expect(
      toDocumentChunkResponse({
        ...chunk,
        pageNumber: null,
        vectorPointId: null,
      } as never),
    ).toMatchObject({ pageNumber: undefined, vectorPointId: undefined });
  });

  it('carries a flag with its document’s title', () => {
    const flag = {
      id: 'f-1',
      documentId: 'doc-1',
      document: { title: 'Handbook' },
      flagType: 'OUTDATED',
      severity: 'INFO',
      detail: 'Old',
      confidenceScore: 0.4,
      detectedAt: T1,
      resolvedAt: T2,
      resolvedById: 'u-2',
      resolution: 'FIXED',
      resolutionComment: 'Updated',
      relatedDocumentId: 'doc-2',
      relatedChunkId: 'c-2',
    };

    expect(toDocumentFlagResponse(flag as never)).toEqual({
      id: 'f-1',
      documentId: 'doc-1',
      documentTitle: 'Handbook',
      flagType: DocumentFlagType.DOCUMENT_FLAG_TYPE_OUTDATED,
      severity: DocumentFlagSeverity.DOCUMENT_FLAG_SEVERITY_INFO,
      detail: 'Old',
      confidenceScore: 0.4,
      detectedAt: at(T1),
      resolvedAt: at(T2),
      resolvedById: 'u-2',
      resolution: DocumentFlagResolution.DOCUMENT_FLAG_RESOLUTION_FIXED,
      resolutionComment: 'Updated',
      relatedDocumentId: 'doc-2',
      relatedChunkId: 'c-2',
    });
    expect(
      toDocumentFlagResponse({
        ...flag,
        confidenceScore: null,
        resolvedById: null,
        resolutionComment: null,
        relatedDocumentId: null,
        relatedChunkId: null,
      } as never),
    ).toMatchObject({
      confidenceScore: undefined,
      resolvedById: undefined,
      resolutionComment: undefined,
      relatedDocumentId: undefined,
      relatedChunkId: undefined,
    });
  });

  it('carries an ingestion job, with no error log as empty', () => {
    const job = {
      id: 'j-1',
      documentId: 'doc-1',
      bullmqJobId: 'b-1',
      status: 'QUEUED',
      errorLog: 'boom',
      errorCode: 'TOO_LONG',
      failedStage: 'PARSING',
      waitingReason: 'AI_ALLOWANCE',
      processedAt: T2,
      createdAt: T1,
    };

    expect(toIngestionJobResponse(job as never)).toEqual({
      id: 'j-1',
      documentId: 'doc-1',
      bullmqJobId: 'b-1',
      status: IngestionJobStatus.INGESTION_JOB_STATUS_QUEUED,
      errorLog: 'boom',
      errorCode: IngestionErrorCode.INGESTION_ERROR_CODE_TOO_LONG,
      failedStage: IngestionStage.INGESTION_STAGE_PARSING,
      waitingReason:
        IngestionWaitingReason.INGESTION_WAITING_REASON_AI_ALLOWANCE,
      processedAt: at(T2),
      createdAt: at(T1),
    });
    expect(
      toIngestionJobResponse({ ...job, errorLog: null } as never).errorLog,
    ).toBe('');
  });

  it('carries an article and its blocks', () => {
    expect(
      toKnowledgeArticleResponse({
        id: 'doc-1',
        title: 'Handbook',
        updatedAt: T2,
        _count: { chunks: 4 },
      } as never),
    ).toEqual({
      id: 'doc-1',
      title: 'Handbook',
      updatedAt: at(T2),
      chunkCount: 4,
    });
    expect(
      toKnowledgeArticleBlockResponse({
        chunkIndex: 1,
        pageNumber: null,
        contentText: 'T',
      } as never),
    ).toEqual({ chunkIndex: 1, pageNumber: undefined, contentText: 'T' });
  });
});

describe('the ingestion helpers', () => {
  it('**a caller sees organization-wide documents and their departments’ ones**', () => {
    expect(
      documentVisibility({
        departmentIds: ['d-1', 'd-2'],
      } as unknown as CallerContext),
    ).toEqual({
      OR: [
        { isOrganizationWide: true },
        { departmentLinks: { some: { departmentId: { in: ['d-1', 'd-2'] } } } },
      ],
    });
  });

  it('**a second live job for a document is FAILED_PRECONDITION**, any other failure passes', () => {
    const duplicate = Object.assign(new Error('dup'), {
      code: 'P2002',
      meta: { target: ONE_LIVE_JOB_INDEX },
    });
    const refused = asConcurrentIngestion(duplicate);

    expect(refused).toBeInstanceOf(RpcException);
    expect((refused as RpcException).getError()).toEqual({
      code: status.FAILED_PRECONDITION,
      message: 'This document is already being processed',
    });
    const other = Object.assign(new Error('dup'), {
      code: 'P2002',
      meta: { target: 'documents_pkey' },
    });
    expect(asConcurrentIngestion(other)).toBe(other);
  });

  it('**sets a status only on a document with no live version**', async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });

    await setStatusUnlessLive(
      { document: { updateMany } } as never,
      'doc-1',
      'FAILED' as never,
    );

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'doc-1', chunks: { none: { isStaged: false } } },
      data: { status: 'FAILED' },
    });
    expect(WITHOUT_LIVE_VERSION).toEqual({
      chunks: { none: { isStaged: false } },
    });
  });

  it('stored bytes are the file and any pending replacement, either absent as zero', () => {
    expect(storedBytes({ fileSizeBytes: 10n, pendingFileSizeBytes: 5n })).toBe(
      15,
    );
    expect(storedBytes({ fileSizeBytes: null, pendingFileSizeBytes: 5n })).toBe(
      5,
    );
    expect(
      storedBytes({ fileSizeBytes: 10n, pendingFileSizeBytes: null }),
    ).toBe(10);
  });
});
