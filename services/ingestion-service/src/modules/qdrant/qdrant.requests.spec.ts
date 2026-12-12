import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { QdrantClient } from '@qdrant/js-client-rest';
import { DelayedError } from 'bullmq';
import {
  collectionAlias,
  EMBEDDING_MODEL,
  QDRANT_COLLECTION,
} from '@synapsedesk/contracts';
import { HOLD_MS, QdrantService, RECHECK_MS } from './qdrant.service';

jest.mock('@qdrant/js-client-rest');

const ALIAS = collectionAlias(EMBEDDING_MODEL);
const DOC = { key: 'document_id', match: { value: 'doc-1' } };
const ORG = { key: 'organization_id', match: { value: 'org-1' } };
const STAGED = { key: 'is_staged', match: { value: true } };

/** What each data call asks Qdrant: the document's own points, in its own tenant. */
describe('QdrantService requests', () => {
  let client: jest.Mocked<QdrantClient>;
  let service: QdrantService;

  beforeEach(() => {
    jest.mocked(QdrantClient).mockClear();
    service = new QdrantService(
      {
        getOrThrow: (key: string) =>
          key === 'AI_EMBEDDING_PROVIDER' ? 'gemini' : 'http://qdrant.test',
      } as unknown as ConfigService,
      {} as never,
    );
    client = jest.mocked(QdrantClient).mock
      .instances[0] as jest.Mocked<QdrantClient>;
    // Ready, so scope writes go through.
    jest.spyOn(service, 'isReady').mockResolvedValue(true);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('**upserts each chunk as a staged point carrying its tenant and scope**', async () => {
    await service.upsertChunks([
      {
        vectorPointId: 'v-1',
        vector: [0.1],
        chunkId: 'c-1',
        documentId: 'doc-1',
        organizationId: 'org-1',
        departmentIds: ['d-1'],
        isOrganizationWide: false,
        isDeleted: false,
      },
    ] as never);

    expect(client.upsert).toHaveBeenCalledWith(ALIAS, {
      wait: true,
      points: [
        {
          id: 'v-1',
          vector: [0.1],
          payload: {
            chunk_id: 'c-1',
            document_id: 'doc-1',
            organization_id: 'org-1',
            department_ids: ['d-1'],
            is_organization_wide: false,
            is_deleted: false,
            is_staged: true,
          },
        },
      ],
    });
  });

  it('upserting nothing asks nothing', async () => {
    await service.upsertChunks([]);
    await expect(service.retrieve([])).resolves.toEqual([]);

    expect(client.upsert).not.toHaveBeenCalled();
    expect(client.retrieve).not.toHaveBeenCalled();
  });

  it('**writes only the scope fields given, on that document’s points in its tenant**', async () => {
    await service.setDocumentScope('doc-1', 'org-1', { isDeleted: true });
    await service.setDocumentScope('doc-1', 'org-1', {
      departmentIds: ['d-2'],
      isOrganizationWide: true,
    });

    expect(client.setPayload).toHaveBeenNthCalledWith(1, ALIAS, {
      wait: true,
      payload: { is_deleted: true },
      filter: { must: [DOC, ORG] },
    });
    expect(client.setPayload).toHaveBeenNthCalledWith(2, ALIAS, {
      wait: true,
      payload: { department_ids: ['d-2'], is_organization_wide: true },
      filter: { must: [DOC, ORG] },
    });
  });

  it('**an empty scope, or no collection yet, writes nothing**', async () => {
    await service.setDocumentScope('doc-1', 'org-1', {});
    jest.mocked(service.isReady).mockResolvedValue(false);
    await service.setDocumentScope('doc-1', 'org-1', { isDeleted: true });

    expect(client.setPayload).not.toHaveBeenCalled();
  });

  it('counts, retrieves and deletes a document’s points in its tenant', async () => {
    client.count.mockResolvedValue({ count: 4 });
    client.retrieve.mockResolvedValue([{ id: 'v-1' }] as never);

    await expect(service.countPoints('doc-1', 'org-1')).resolves.toBe(4);
    await expect(service.retrieve(['v-1'])).resolves.toEqual([{ id: 'v-1' }]);
    await service.deleteDocumentPoints('doc-1', 'org-1');

    expect(client.count).toHaveBeenCalledWith(ALIAS, {
      exact: true,
      filter: { must: [DOC, ORG] },
    });
    expect(client.retrieve).toHaveBeenCalledWith(ALIAS, {
      ids: ['v-1'],
      with_payload: true,
    });
    expect(client.delete).toHaveBeenCalledWith(ALIAS, {
      wait: true,
      filter: { must: [DOC, ORG] },
    });
  });

  it('**purging deletes the staged version, or all of it but the points kept, which become staged**', async () => {
    await service.purgeStagedPoints('doc-1', 'org-1');
    await service.purgeStagedPoints('doc-1', 'org-1', ['v-1']);

    expect(client.delete).toHaveBeenCalledWith(ALIAS, {
      wait: true,
      filter: { must: [DOC, ORG, STAGED] },
    });
    expect(client.batchUpdate).toHaveBeenCalledWith(ALIAS, {
      wait: true,
      operations: [
        {
          delete: {
            filter: {
              must: [DOC, ORG, STAGED],
              must_not: [{ has_id: ['v-1'] }],
            },
          },
        },
        {
          set_payload: {
            payload: { is_staged: true },
            filter: { must: [DOC, ORG, { has_id: ['v-1'] }] },
          },
        },
      ],
    });
  });

  it('**a swap deletes the live version and makes the staged one live, with its scope**', async () => {
    await service.swapDocumentPoints('doc-1', 'org-1', {
      departmentIds: ['d-1'],
      isOrganizationWide: true,
      isDeleted: false,
    });

    expect(client.batchUpdate).toHaveBeenCalledWith(ALIAS, {
      wait: true,
      operations: [
        { delete: { filter: { must: [DOC, ORG], must_not: [STAGED] } } },
        {
          set_payload: {
            payload: {
              is_staged: false,
              department_ids: ['d-1'],
              is_organization_wide: true,
              is_deleted: false,
            },
            filter: { must: [DOC, ORG, STAGED] },
          },
        },
      ],
    });
  });

  it('**the nearest neighbors are live points of other documents in the same tenant**', async () => {
    client.query.mockResolvedValue({
      points: [
        {
          id: 'v-9',
          score: 0.93,
          payload: { chunk_id: 'c-9', document_id: 'doc-9' },
        },
      ],
    } as never);

    await expect(
      service.nearestInOtherDocuments('v-1', 'doc-1', 'org-1', 5, 0.8),
    ).resolves.toEqual([{ chunkId: 'c-9', documentId: 'doc-9', score: 0.93 }]);
    expect(client.query).toHaveBeenCalledWith(ALIAS, {
      query: 'v-1',
      limit: 5,
      score_threshold: 0.8,
      with_payload: ['chunk_id', 'document_id'],
      filter: {
        must: [ORG, { key: 'is_deleted', match: { value: false } }],
        must_not: [DOC, STAGED],
      },
    });
  });

  it('is reachable when the server answers', async () => {
    client.collectionExists.mockResolvedValue({ exists: true });

    await expect(service.isReachable()).resolves.toBe(true);
    expect(client.collectionExists).toHaveBeenCalledWith(QDRANT_COLLECTION);
  });
});

describe('QdrantService readiness', () => {
  const build = () => {
    jest.mocked(QdrantClient).mockClear();
    const service = new QdrantService(
      {
        getOrThrow: (key: string) =>
          key === 'AI_EMBEDDING_PROVIDER' ? 'gemini' : 'u',
      } as never,
      {} as never,
    );
    const ensure = jest.spyOn(service, 'ensureCollection');
    return { service, ensure };
  };
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('**checks again only after the recheck interval, and stays ready once ready**', async () => {
    jest.useFakeTimers({ now: new Date('2026-03-01T00:00:00Z') });
    const { service, ensure } = build();
    ensure.mockResolvedValue(false);

    await expect(service.isReady()).resolves.toBe(false);
    jest.advanceTimersByTime(RECHECK_MS - 1);
    await service.isReady();
    expect(ensure).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    ensure.mockResolvedValue(true);
    await expect(service.isReady()).resolves.toBe(true);
    jest.advanceTimersByTime(RECHECK_MS * 5);
    await expect(service.isReady()).resolves.toBe(true);
    expect(ensure).toHaveBeenCalledTimes(2);
  });

  it('**holds a job for the hold time while not ready**, and lets it through when ready', async () => {
    jest.useFakeTimers({ now: new Date('2026-03-01T00:00:00Z') });
    const { service, ensure } = build();
    const job = { moveToDelayed: jest.fn() };
    ensure.mockResolvedValue(false);

    await expect(
      service.holdUnlessReady(job as never, 'tok'),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(Date.now() + HOLD_MS, 'tok');

    const ready = build();
    ready.ensure.mockResolvedValue(true);
    await expect(
      ready.service.holdUnlessReady(job as never),
    ).resolves.toBeUndefined();
  });

  it('boot warns while there is no complete collection, and is quiet once there is', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const missing = build();
    missing.ensure.mockResolvedValue(false);

    await missing.service.onApplicationBootstrap();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `No complete collection for ${EMBEDDING_MODEL} yet`,
      ),
    );

    warn.mockClear();
    const ready = build();
    ready.ensure.mockResolvedValue(true);
    await ready.service.onApplicationBootstrap();
    expect(warn).not.toHaveBeenCalled();
  });
});
