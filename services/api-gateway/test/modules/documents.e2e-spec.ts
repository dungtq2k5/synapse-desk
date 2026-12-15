import {
  DocumentFileType as ProtoDocumentFileType,
  DocumentStatus as ProtoDocumentStatus,
  DocumentFlagResolution as ProtoDocumentFlagResolution,
  DocumentFlagSeverity as ProtoDocumentFlagSeverity,
  DocumentFlagType as ProtoDocumentFlagType,
  toProtoDocumentFlagType,
} from '@synapsedesk/grpc-proto';
import {
  DocumentFlagType,
  DocumentStatus,
  MAX_DOCUMENT_BYTES,
} from '@synapsedesk/contracts';
import { withHttpStatus } from '@synapsedesk/core';
import { of, throwError } from 'rxjs';
import { faker } from '@faker-js/faker';
import { status as GrpcStatus } from '@grpc/grpc-js';
import { MAX_FLAG_RESOLUTION_COMMENT_LENGTH } from '@synapsedesk/contracts';
import {
  API,
  E2eFixture,
  anonymousAgent,
  authenticatedAgent,
  bootstrapE2eTest,
  flushTestRedis,
} from '../utils';
import { grpcError, timestamp, wirePage } from '../fixtures/wire';
import {
  IngestionErrorCode as ProtoIngestionErrorCode,
  IngestionJobStatus as ProtoIngestionJobStatus,
  IngestionWaitingReason as ProtoIngestionWaitingReason,
  SortOrder,
} from '@synapsedesk/grpc-proto';
import { signedUploadHeaders } from '@synapsedesk/testing/upload';

/**
 * Domain C's document surface at the HTTP boundary.
 *
 * ingestion-service is stubbed: the quota gate, the visibility predicate and
 * the fan-out ordering all have their own suite against a real database. What
 * is under test here is what only exists at this layer — the READ/WRITE
 * permission split, the two-layer upload validation, and the route ordering
 * that `presign` and `storage` would otherwise lose to `:id`.
 */
describe('Documents at the HTTP boundary (e2e)', () => {
  let fx: E2eFixture;

  const documentId = faker.string.uuid();
  const chunkId = faker.string.uuid();

  const wireDocument = (overrides: Record<string, unknown> = {}) => ({
    id: documentId,
    organizationId: faker.string.uuid(),
    createdById: faker.string.uuid(),
    title: '2026 Employee Handbook',
    fileUrl: 'organizations/o/documents/d/abc.pdf',
    fileType: ProtoDocumentFileType.DOCUMENT_FILE_TYPE_PDF,
    fileSizeBytes: 2048,
    isOrganizationWide: true,
    status: ProtoDocumentStatus.DOCUMENT_STATUS_PENDING,
    departmentIds: [],
    chunkCount: 0,
    ocrLanguages: [],
    createdAt: timestamp(),
    updatedAt: timestamp(),
    deletedAt: undefined,
    deletedById: undefined,
    latestJob: undefined,
    ...overrides,
  });

  const presign = {
    contentType: 'application/pdf',
    sizeBytes: 2048,
    fileName: 'handbook.pdf',
  };

  const confirm = {
    objectPath: 'organizations/o/documents/d/abc.pdf',
    title: '2026 Employee Handbook',
  };

  beforeAll(async () => {
    await flushTestRedis();
    fx = await bootstrapE2eTest();
  });

  beforeEach(async () => {
    await flushTestRedis();
    jest.clearAllMocks();
  });

  afterAll(() => fx.close());

  describe('GET /documents', () => {
    it('1. is readable by a member with NO permissions', async () => {
      // A knowledge base exists to be read by everyone in the tenant. Gating
      // reads would mean an agent needed a grant to look something up, and the
      // narrowing that matters — org-wide ∪ their departments — happens in
      // ingestion-service, per row rather than per route.
      fx.stubs.document.listDocuments.mockReturnValue(
        of({ items: [wireDocument()], meta: wirePage([]).meta }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: [],
      }).get(`${API}/documents`);

      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(1);
    });

    it('2. renders an absent deletedAt as null, never missing', async () => {
      fx.stubs.document.listDocuments.mockReturnValue(
        of({ items: [wireDocument()], meta: wirePage([]).meta }),
      );

      const res = await authenticatedAgent(fx.app).get(`${API}/documents`);

      expect(res.body.data.items[0]).toHaveProperty('deletedAt', null);
      expect(res.body.data.items[0]).toHaveProperty('deletedById', null);
    });

    it('2b. relays the newest job as latestJob, and none as null', async () => {
      fx.stubs.document.listDocuments.mockReturnValue(
        of({
          items: [
            wireDocument({
              status: ProtoDocumentStatus.DOCUMENT_STATUS_INDEXED,
              latestJob: {
                status: ProtoIngestionJobStatus.INGESTION_JOB_STATUS_FAILED,
                waitingReason:
                  ProtoIngestionWaitingReason.INGESTION_WAITING_REASON_UNSPECIFIED,
                errorCode:
                  ProtoIngestionErrorCode.INGESTION_ERROR_CODE_PROVIDER_FAILURE,
              },
            }),
            wireDocument(),
          ],
          meta: wirePage([]).meta,
        }),
      );

      const res = await authenticatedAgent(fx.app).get(`${API}/documents`);

      expect(res.body.data.items[0].latestJob).toEqual({
        status: 'FAILED',
        waitingReason: null,
        errorCode: 'PROVIDER_FAILURE',
      });
      expect(res.body.data.items[1].latestJob).toBeNull();
    });

    it('3. forwards ABSENT filters as UNSPECIFIED and empty strings', async () => {
      fx.stubs.document.listDocuments.mockReturnValue(
        of({ items: [], meta: wirePage([]).meta }),
      );

      await authenticatedAgent(fx.app).get(`${API}/documents`);

      const [request] = fx.stubs.document.listDocuments.mock.calls[0];
      // `status` is enumerated and goes as proto3's zero value, which is what
      // the empty string used to stand in for. `departmentId` is a uuid, not a
      // vocabulary, so it stays a string.
      expect(request.status).toBe(
        ProtoDocumentStatus.DOCUMENT_STATUS_UNSPECIFIED,
      );
      expect(request.departmentId).toBe('');
      expect(request.includeDeleted).toBe(false);
    });

    it('4. REJECTS a status outside the enum', async () => {
      const res = await authenticatedAgent(fx.app).get(
        `${API}/documents?status=NONSENSE`,
      );

      expect(res.status).toBe(400);
      expect(fx.stubs.document.listDocuments).not.toHaveBeenCalled();
    });
  });

  describe('GET /documents/:id', () => {
    it('**asks ingestion for the document in the path**', async () => {
      const id = faker.string.uuid();
      fx.stubs.document.getDocument.mockReturnValue(of(wireDocument({ id })));

      const res = await authenticatedAgent(fx.app).get(
        `${API}/documents/${id}`,
      );

      expect(res.status).toBe(200);
      expect(fx.stubs.document.getDocument.mock.calls[0][0]).toEqual({ id });
      expect(res.body.data.id).toBe(id);
    });
  });

  describe('POST /documents/presign', () => {
    it('1. requires document.create', async () => {
      const res = await authenticatedAgent(fx.app, { permissionCodes: [] })
        .post(`${API}/documents/presign`)
        .send(presign);

      expect(res.status).toBe(403);
      expect(fx.stubs.document.presignDocument).not.toHaveBeenCalled();
    });

    it('2. answers 200 with a URL — nothing is CREATED yet', async () => {
      // A 201 would tell a client the document existed when all it has is
      // permission to upload one. The row appears at confirm.
      fx.stubs.document.presignDocument.mockReturnValue(
        of({
          uploadUrl: 'https://storage.example/put',
          uploadMethod: 'PUT',
          uploadHeaders: signedUploadHeaders('application/pdf', 4096),
          objectPath: 'organizations/o/documents/d/abc.pdf',
          expiresAt: timestamp(),
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/presign`)
        .send(presign);

      expect(res.status).toBe(200);
      expect(res.body.data.uploadUrl).toBeTruthy();
      // What ingestion is asked to sign: the upload as the caller described it.
      expect(fx.stubs.document.presignDocument.mock.calls[0][0]).toMatchObject(
        presign,
      );
      // Relayed exactly: on a real bucket a PUT without them fails.
      expect(res.body.data.uploadHeaders).toEqual(
        signedUploadHeaders('application/pdf', 4096),
      );
    });

    it('3. REJECTS a disallowed type before any network call', async () => {
      // The first of two layers. storage-service checks the same list against
      // its own `PURPOSE_POLICY`; neither can be dropped because the other
      // exists, and this one saves a network hop.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/presign`)
        .send({ ...presign, contentType: 'application/x-httpd-php' });

      expect(res.status).toBe(400);
      expect(fx.stubs.document.presignDocument).not.toHaveBeenCalled();
    });

    it('**3b. and `.doc` is refused HERE rather than failing in the parser**', async () => {
      // `application/msword` was an accepted document type and could never
      // have worked: mammoth reads OOXML, and a Word 97-2003 file is an OLE2
      // compound binary that throws `Can't find end of central directory :
      // is this a zip file ?`.
      //
      // **A bare `Error`, so it missed the deterministic-refusal arm** and cost
      // `attempts: 3` — three download-and-parse cycles to reach an `error_log`
      // that asked a tenant whether their Word document was a zip file.
      // Refusing at presign is the same verdict delivered once, in the one
      // place it can carry a message the uploader can act on.
      //
      // Separate from test 3 because the type is not arbitrary: `.php` was never
      // accepted, while this one was, and a regression re-adding it would leave
      // 3 green.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/presign`)
        .send({ ...presign, contentType: 'application/msword' });

      expect(res.status).toBe(400);
      expect(fx.stubs.document.presignDocument).not.toHaveBeenCalled();
    });

    it('4. REJECTS a file over the cap and ACCEPTS one exactly at it', async () => {
      fx.stubs.document.presignDocument.mockReturnValue(
        of({
          uploadUrl: 'u',
          uploadMethod: 'PUT',
          uploadHeaders: signedUploadHeaders('application/pdf', 4096),
          objectPath: 'p',
          expiresAt: timestamp(),
        }),
      );
      const client = authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      });

      const over = await client
        .post(`${API}/documents/presign`)
        .send({ ...presign, sizeBytes: MAX_DOCUMENT_BYTES + 1 });
      const at = await client
        .post(`${API}/documents/presign`)
        .send({ ...presign, sizeBytes: MAX_DOCUMENT_BYTES });

      expect(over.status).toBe(400);
      // The boundary. Off-by-one here rejects a legal 25 MB PDF and nobody
      // notices until somebody uploads one.
      expect(at.status).toBe(200);
    });

    it('5. maps an over-quota refusal to 429, not 403', async () => {
      // The caller IS allowed to upload documents; they have run out of room.
      // A 403 would send an admin looking at role grants.
      fx.stubs.document.presignDocument.mockReturnValue(
        throwError(() =>
          grpcError(GrpcStatus.RESOURCE_EXHAUSTED, 'Storage quota exceeded'),
        ),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/presign`)
        .send(presign);

      expect(res.status).toBe(429);
    });

    it('6. honors a 402 HINT over the code table, and strips the marker', async () => {
      // The AI cap answers 402 Payment Required, which no gRPC code means — so
      // the status rides in the details behind a marker the filter strips. This
      // asserts BOTH halves: that the override wins, and that the marker never
      // reaches the client. A leaked "[http:402]" in a user-facing message
      // would be the obvious symptom of getting this half right and that half
      // wrong.
      fx.stubs.document.presignDocument.mockReturnValue(
        throwError(() =>
          grpcError(
            GrpcStatus.RESOURCE_EXHAUSTED,
            withHttpStatus(402, 'This workspace has used its AI allowance'),
          ),
        ),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/presign`)
        .send(presign);

      expect(res.status).toBe(402);
      expect(res.body.error).toMatch(
        /^This workspace has used its AI allowance/,
      );
      expect(res.body.error).not.toContain('[http:');
    });
  });

  describe('POST /documents/confirm', () => {
    it('1. creates the document and answers 201', async () => {
      fx.stubs.document.confirmDocument.mockReturnValue(of(wireDocument()));

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send(confirm);

      expect(res.status).toBe(201);
      expect(res.body.data.status).toBe(DocumentStatus.PENDING);
    });

    it('2. defaults isOrganizationWide to TRUE', async () => {
      // The permissive default is deliberate: a knowledge base whose documents
      // defaulted to invisible looks broken to everyone who did not also
      // configure departments, and the failure mode of that default is a
      // support ticket rather than a disclosure.
      fx.stubs.document.confirmDocument.mockReturnValue(of(wireDocument()));

      await authenticatedAgent(fx.app, { permissionCodes: ['document.create'] })
        .post(`${API}/documents/confirm`)
        .send(confirm);

      const [request] = fx.stubs.document.confirmDocument.mock.calls[0];
      expect(request.isOrganizationWide).toBe(true);
      expect(request.departmentIds).toEqual([]);
    });

    it('**an unsupported OCR language is a 400**', async () => {
      // Rule 1. The set lives in `@synapsedesk/contracts` beside the
      // mime allowlist, because the gateway validates it and ingestion-service
      // consumes it.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send({ ...confirm, ocrLanguages: ['klingon'] });

      expect(res.status).toBe(400);
    });

    it('**TWO non-Latin scripts are rejected** — the rule nobody guesses', async () => {
      // Rule 3, and the one that carries real information: accuracy
      // degrades with script MIXING, not with count. `jpn+chi_sim` is two
      // models competing over the same Han characters and is close to
      // worthless, while `eng+fra` costs almost nothing — so a size cap alone
      // would permit exactly the combination that does the most damage.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send({ ...confirm, ocrLanguages: ['ja', 'zh'] });

      expect(res.status).toBe(400);
    });

    it('**more than four languages is a 400** — the measured cap', async () => {
      // And the number came from a measurement rather than the
      // document: extra languages cost no ACCURACY (four scored identically to
      // one) but roughly 40% more time, and CJK models cost most. So the cap
      // is a CPU bound, and four permits every realistic document — one
      // language, English terms, and a CJK script.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send({ ...confirm, ocrLanguages: ['vi', 'en', 'fr', 'de', 'pt'] });

      expect(res.status).toBe(400);
    });

    it('and exactly four is allowed', async () => {
      // The boundary in the permitted direction. Asserted because a cap tested
      // only from above passes just as well when it is off by one.
      fx.stubs.document.confirmDocument.mockReturnValue(of(wireDocument()));

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send({ ...confirm, ocrLanguages: ['vi', 'en', 'fr', 'de'] });

      expect(res.status).toBe(201);
    });

    it('but one non-Latin plus Latin languages is allowed', async () => {
      // The over-refusal direction. A Japanese policy with English technical
      // terms is an ordinary document, and this is the case rule 3 must not
      // catch.
      fx.stubs.document.confirmDocument.mockReturnValue(of(wireDocument()));

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send({ ...confirm, ocrLanguages: ['ja', 'en'] });

      expect(res.status).toBe(201);

      const [request] = fx.stubs.document.confirmDocument.mock.calls[0];
      // **Order preserved.** Tesseract may weight the first language, so the
      // list is passed as given rather than sorted or de-duplicated into a set.
      expect(request.ocrLanguages).toEqual(['ja', 'en']);
    });

    it('and an absent field reaches the service as `[]`, never undefined', async () => {
      // `[]` and absent are the same value all the way down — Prisma scalar
      // lists cannot be null, so there is no third state to preserve.
      fx.stubs.document.confirmDocument.mockReturnValue(of(wireDocument()));

      await authenticatedAgent(fx.app, { permissionCodes: ['document.create'] })
        .post(`${API}/documents/confirm`)
        .send(confirm);

      const [request] = fx.stubs.document.confirmDocument.mock.calls[0];
      expect(request.ocrLanguages).toEqual([]);
    });

    it('3. REJECTS a non-UUID department id', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send({
          ...confirm,
          isOrganizationWide: false,
          departmentIds: ['nope'],
        });

      expect(res.status).toBe(400);
    });

    it('4. maps a replayed confirm to 409', async () => {
      fx.stubs.document.confirmDocument.mockReturnValue(
        throwError(() =>
          grpcError(GrpcStatus.ALREADY_EXISTS, 'Already confirmed'),
        ),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.create'],
      })
        .post(`${API}/documents/confirm`)
        .send(confirm);

      expect(res.status).toBe(409);
    });
  });

  describe('route ordering', () => {
    it('1. GET /documents/storage is not swallowed by :id', async () => {
      // `:id` would match `storage` and `ParseUUIDPipe` would turn it into a
      // 400 that reads as a client bug rather than a routing mistake. The same
      // hazard `bulk/status` hit in Domain B and `by-number` before that.
      fx.stubs.document.getStorageUsage.mockReturnValue(
        of({ usedBytes: 1000, limitBytes: 5000, documentCount: 2 }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/storage`);

      expect(res.status).toBe(200);
      expect(res.body.data.usedBytes).toBe(1000);
      expect(fx.stubs.document.getDocument).not.toHaveBeenCalled();
    });

    it('2. POST /documents/presign is not swallowed by :id', async () => {
      fx.stubs.document.presignDocument.mockReturnValue(
        of({
          uploadUrl: 'u',
          uploadMethod: 'PUT',
          uploadHeaders: signedUploadHeaders('application/pdf', 4096),
          objectPath: 'p',
          expiresAt: timestamp(),
        }),
      );

      await authenticatedAgent(fx.app, { permissionCodes: ['document.create'] })
        .post(`${API}/documents/presign`)
        .send(presign);

      expect(fx.stubs.document.presignDocument).toHaveBeenCalledTimes(1);
    });

    it('3. GET /documents/:id/chunks/:chunkId reaches the chunk route', async () => {
      fx.stubs.document.getDocumentChunk.mockReturnValue(
        of({
          id: chunkId,
          documentId,
          chunkIndex: 0,
          contentText: 'text',
          pageNumber: 4,
          tokenCount: 128,
          vectorPointId: undefined,
          createdAt: timestamp(),
        }),
      );

      const res = await authenticatedAgent(fx.app).get(
        `${API}/documents/${documentId}/chunks/${chunkId}`,
      );

      expect(res.status).toBe(200);
      expect(fx.stubs.document.listDocumentChunks).not.toHaveBeenCalled();
    });
  });

  describe('write permissions', () => {
    it('1. PATCH requires document.update', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      })
        .patch(`${API}/documents/${documentId}`)
        .send({ title: 'Renamed' });

      expect(res.status).toBe(403);
    });

    it('2. DELETE requires document.delete and answers 204', async () => {
      fx.stubs.document.deleteDocument.mockReturnValue(of({}));

      const refused = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      }).delete(`${API}/documents/${documentId}`);
      const allowed = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.delete'],
      }).delete(`${API}/documents/${documentId}`);

      expect(refused.status).toBe(403);
      expect(allowed.status).toBe(204);
    });

    it('3. PUT departments requires document.share, NOT document.update', async () => {
      // Sharing is a different right from editing: renaming a document and
      // changing who can see it are not the same decision, and one permission
      // covering both would grant the second to anyone who could do the first.
      fx.stubs.document.setDocumentDepartments.mockReturnValue(
        of(wireDocument()),
      );

      const refused = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      })
        .put(`${API}/documents/${documentId}/departments`)
        .send({ departmentIds: [faker.string.uuid()] });
      const allowed = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.share'],
      })
        .put(`${API}/documents/${documentId}/departments`)
        .send({ departmentIds: [faker.string.uuid()] });

      expect(refused.status).toBe(403);
      expect(allowed.status).toBe(200);
    });

    it('4. maps the org-wide scoping conflict to 409', async () => {
      fx.stubs.document.setDocumentDepartments.mockReturnValue(
        throwError(() =>
          grpcError(GrpcStatus.ABORTED, 'This document is organization-wide'),
        ),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.share'],
      })
        .put(`${API}/documents/${documentId}/departments`)
        .send({ departmentIds: [faker.string.uuid()] });

      expect(res.status).toBe(409);
    });

    it('5. restore requires document.delete — the recycle bin is one right', async () => {
      fx.stubs.document.restoreDocument.mockReturnValue(of(wireDocument()));

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.delete'],
      }).post(`${API}/documents/${documentId}/restore`);

      expect(res.status).toBe(200);
    });

    it('6. maps a taken-hash restore to 409', async () => {
      fx.stubs.document.restoreDocument.mockReturnValue(
        throwError(() =>
          grpcError(
            GrpcStatus.ALREADY_EXISTS,
            'Another document holds that slot',
          ),
        ),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.delete'],
      }).post(`${API}/documents/${documentId}/restore`);

      expect(res.status).toBe(409);
    });
  });

  describe('lifecycle', () => {
    const wireJob = (overrides: Record<string, unknown> = {}) => ({
      id: faker.string.uuid(),
      documentId,
      bullmqJobId: 'bull-1',
      status: ProtoIngestionJobStatus.INGESTION_JOB_STATUS_QUEUED,
      errorLog: '',
      errorCode: 0,
      failedStage: 0,
      waitingReason: 0,
      processedAt: undefined,
      createdAt: timestamp(),
      ...overrides,
    });

    it('1. reindex requires document.reindex and answers 202 with the JOB', async () => {
      // 202 and not 200: the work has been accepted, not done, and the body is
      // the handle to watch it with.
      fx.stubs.document.reindexDocument.mockReturnValue(of(wireJob()));

      const refused = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      }).post(`${API}/documents/${documentId}/reindex`);
      const allowed = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.reindex'],
      }).post(`${API}/documents/${documentId}/reindex`);

      expect(refused.status).toBe(403);
      expect(allowed.status).toBe(202);
      expect(allowed.body.data.documentId).toBe(documentId);
      expect(allowed.body.data.status).toBe('QUEUED');
    });

    it('2. maps "already running" to 400, not 409', async () => {
      // FAILED_PRECONDITION is 400 everywhere in this gateway. 409 would read
      // as a duplicate, and nothing here is a duplicate.
      fx.stubs.document.reindexDocument.mockReturnValue(
        throwError(() =>
          grpcError(
            GrpcStatus.FAILED_PRECONDITION,
            'This document is already being processed',
          ),
        ),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.reindex'],
      }).post(`${API}/documents/${documentId}/reindex`);

      expect(res.status).toBe(400);
    });

    it('3. replace requires document.update and answers 202 with the DOCUMENT', async () => {
      fx.stubs.document.replaceDocument.mockReturnValue(of(wireDocument()));

      const refused = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.reindex'],
      })
        .post(`${API}/documents/${documentId}/replace`)
        .send({ objectPath: 'organizations/o/documents/d/new.pdf' });
      const allowed = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      })
        .post(`${API}/documents/${documentId}/replace`)
        .send({ objectPath: 'organizations/o/documents/d/new.pdf' });

      expect(refused.status).toBe(403);
      expect(allowed.status).toBe(202);
      expect(allowed.body.data.id).toBe(documentId);
    });

    it('4. **replace does not accept a contentType or sizeBytes**', async () => {
      // `forbidNonWhitelisted` is what makes this a 400 rather than a silent
      // strip — and a silent strip is the failure that matters, because the
      // caller would believe they had declared something.
      fx.stubs.document.replaceDocument.mockReturnValue(of(wireDocument()));

      // ONE extra field per request. Sending both at once cannot tell which
      // one is refused, so it would keep passing after either was quietly
      // allowed back in — which is the whole thing being guarded here.
      const agent = () =>
        authenticatedAgent(fx.app, { permissionCodes: ['document.update'] });

      const withType = await agent()
        .post(`${API}/documents/${documentId}/replace`)
        .send({
          objectPath: 'organizations/o/documents/d/new.pdf',
          contentType: 'application/pdf',
        });
      const withSize = await agent()
        .post(`${API}/documents/${documentId}/replace`)
        .send({
          objectPath: 'organizations/o/documents/d/new.pdf',
          sizeBytes: 2048,
        });

      expect(withType.status).toBe(400);
      expect(withSize.status).toBe(400);
      expect(fx.stubs.document.replaceDocument).not.toHaveBeenCalled();
    });

    it('5. replace forwards ocrLanguages, lower-cased and de-duplicated', async () => {
      // The reason the field is on this route at all: re-reading a scan in the
      // right language is a common reason to replace one.
      fx.stubs.document.replaceDocument.mockReturnValue(of(wireDocument()));

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      })
        .post(`${API}/documents/${documentId}/replace`)
        .send({
          objectPath: 'organizations/o/documents/d/new.pdf',
          ocrLanguages: ['VI', 'vi', 'en'],
        });

      expect(res.status).toBe(202);
      expect(fx.stubs.document.replaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          id: documentId,
          ocrLanguages: ['vi', 'en'],
        }),
        expect.anything(),
      );
    });

    it('6. maps a replayed confirm to 409', async () => {
      fx.stubs.document.replaceDocument.mockReturnValue(
        throwError(() =>
          grpcError(
            GrpcStatus.ALREADY_EXISTS,
            'That upload has already been confirmed',
          ),
        ),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      })
        .post(`${API}/documents/${documentId}/replace`)
        .send({ objectPath: 'organizations/o/documents/d/new.pdf' });

      expect(res.status).toBe(409);
    });
  });

  describe('download and chunks', () => {
    it('1. download is open to any member who can see the document', async () => {
      fx.stubs.document.downloadDocument.mockReturnValue(
        of({
          downloadUrl: 'https://storage.example/signed',
          expiresAt: timestamp(),
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: [],
      }).get(`${API}/documents/${documentId}/download`);

      expect(res.status).toBe(200);
      expect(res.body.data.downloadUrl).toBeTruthy();
    });

    it('2. a chunk with no vectorPointId renders NULL, not missing', async () => {
      // The absence is meaningful — that chunk is not retrievable yet — so the
      // REST contract reports it rather than dropping the key.
      fx.stubs.document.getDocumentChunk.mockReturnValue(
        of({
          id: chunkId,
          documentId,
          chunkIndex: 0,
          contentText: 'text',
          pageNumber: undefined,
          tokenCount: 128,
          vectorPointId: undefined,
          createdAt: timestamp(),
        }),
      );

      const res = await authenticatedAgent(fx.app).get(
        `${API}/documents/${documentId}/chunks/${chunkId}`,
      );

      expect(res.body.data).toHaveProperty('vectorPointId', null);
      expect(res.body.data).toHaveProperty('pageNumber', null);
    });

    describe('the chunk list', () => {
      const chunk = (chunkIndex: number) => ({
        id: faker.string.uuid(),
        documentId,
        chunkIndex,
        contentText: `passage ${chunkIndex}`,
        pageNumber: 1,
        tokenCount: 10,
        vectorPointId: faker.string.uuid(),
        createdAt: timestamp(),
      });
      const list = () =>
        authenticatedAgent(fx.app, { permissionCodes: ['document.read'] });

      it('**with no query, answers in reading order**', async () => {
        fx.stubs.document.listDocumentChunks.mockReturnValue(
          of(wirePage([chunk(0), chunk(1)])),
        );

        const res = await list().get(`${API}/documents/${documentId}/chunks`);

        expect(res.status).toBe(200);
        const [[request]] = fx.stubs.document.listDocumentChunks.mock.calls;
        expect(request.page).toMatchObject({
          sortBy: 'chunkIndex',
          sortOrder: SortOrder.SORT_ORDER_ASC,
        });
        expect(
          res.body.data.items.map(
            (item: { chunkIndex: number }) => item.chunkIndex,
          ),
        ).toEqual([0, 1]);
      });

      it('refuses a sort a chunk does not have', async () => {
        const res = await list()
          .get(`${API}/documents/${documentId}/chunks`)
          .query({ sortBy: 'createdAt' });

        expect(res.status).toBe(400);
        expect(fx.stubs.document.listDocumentChunks).not.toHaveBeenCalled();
      });

      it('refuses the document list’s filters, like any unknown field', async () => {
        const res = await list()
          .get(`${API}/documents/${documentId}/chunks`)
          .query({ status: 'INDEXED' });

        expect(res.status).toBe(400);
        expect(fx.stubs.document.listDocumentChunks).not.toHaveBeenCalled();
      });
    });

    it('3. the citation deep-link needs no permission', async () => {
      // A citation in an AI answer is useless if following it needs a grant the
      // reader does not have.
      fx.stubs.document.getDocumentChunk.mockReturnValue(
        of({
          id: chunkId,
          documentId,
          chunkIndex: 0,
          contentText: 'text',
          pageNumber: 1,
          tokenCount: 10,
          vectorPointId: faker.string.uuid(),
          createdAt: timestamp(),
        }),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: [],
      }).get(`${API}/documents/${documentId}/chunks/${chunkId}`);

      expect(res.status).toBe(200);
    });
  });

  describe('access', () => {
    it('1. refuses an ANONYMOUS caller', async () => {
      const res = await anonymousAgent(fx.app).get(`${API}/documents`);

      expect(res.status).toBe(401);
    });

    it('2. rejects a NON-UUID document id', async () => {
      const res = await authenticatedAgent(fx.app).get(
        `${API}/documents/not-a-uuid`,
      );

      expect(res.status).toBe(400);
    });

    it('3. maps a cross-tenant read to 404', async () => {
      fx.stubs.document.getDocument.mockReturnValue(
        throwError(() =>
          grpcError(GrpcStatus.NOT_FOUND, 'No document with that id'),
        ),
      );

      const res = await authenticatedAgent(fx.app).get(
        `${API}/documents/${documentId}`,
      );

      expect(res.status).toBe(404);
    });
  });

  // ------------------------------------------------- the flag list

  const wireFlag = (overrides: Record<string, unknown> = {}) => ({
    id: faker.string.uuid(),
    documentId,
    documentTitle: '2019 Expense Policy',
    flagType: ProtoDocumentFlagType.DOCUMENT_FLAG_TYPE_UNRETRIEVED,
    severity: ProtoDocumentFlagSeverity.DOCUMENT_FLAG_SEVERITY_INFO,
    detail: 'Indexed and never retrieved.',
    confidenceScore: undefined,
    detectedAt: timestamp(),
    // An OPEN flag: unresolved, with UNSPECIFIED standing for "no resolution
    // yet" rather than for a value this build cannot name.
    resolvedAt: undefined,
    resolvedById: undefined,
    resolution:
      ProtoDocumentFlagResolution.DOCUMENT_FLAG_RESOLUTION_UNSPECIFIED,
    resolutionComment: undefined,
    relatedDocumentId: undefined,
    relatedChunkId: undefined,
    ...overrides,
  });

  describe('GET /documents/flags', () => {
    const stubFlags = (items: ReturnType<typeof wireFlag>[]) =>
      fx.stubs.document.listDocumentFlags.mockReturnValue(
        of({ items, meta: wirePage([]).meta }),
      );

    it('1. is not swallowed by :id', async () => {
      // Same hazard as `storage` and `presign` — `:id` matches `flags` and
      // `ParseUUIDPipe` turns it into a 400 that reads as a client bug.
      stubFlags([wireFlag()]);

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags`);

      expect(res.status).toBe(200);
      expect(fx.stubs.document.getDocument).not.toHaveBeenCalled();
    });

    it('2. accepts UNRETRIEVED as well as UNCITED', async () => {
      // The point of the hardening sweep. They were one flag under a name that fitted
      // only `UNRETRIEVED`, and a filter that offered only `UNCITED` would
      // re-merge them in practice: the type nobody can select is the type
      // nobody sees.
      stubFlags([]);

      const agent = authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      });

      for (const type of [
        DocumentFlagType.UNRETRIEVED,
        DocumentFlagType.UNCITED,
      ]) {
        const res = await agent.get(`${API}/documents/flags?type=${type}`);

        expect(res.status).toBe(200);
        expect(fx.stubs.document.listDocumentFlags).toHaveBeenLastCalledWith(
          // Converted on the way out: the QUERY carries the domain name and the
          // WIRE carries the enum's number.
          expect.objectContaining({
            flagTypes: [toProtoDocumentFlagType(type)],
          }),
          expect.anything(),
        );
      }
    });

    it('3. accepts BOTH types in one request', async () => {
      stubFlags([]);

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(
        `${API}/documents/flags?type=${DocumentFlagType.UNRETRIEVED}&type=${DocumentFlagType.UNCITED}`,
      );

      expect(res.status).toBe(200);
      expect(fx.stubs.document.listDocumentFlags).toHaveBeenCalledWith(
        expect.objectContaining({
          flagTypes: [
            toProtoDocumentFlagType(DocumentFlagType.UNRETRIEVED),
            toProtoDocumentFlagType(DocumentFlagType.UNCITED),
          ],
        }),
        expect.anything(),
      );
    });

    it('4. sends an EMPTY filter when none is given', async () => {
      // Empty means every type. A default of one type would hide the others
      // from anyone who never touched the filter — which is most people.
      stubFlags([]);

      await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags`);

      expect(fx.stubs.document.listDocumentFlags).toHaveBeenCalledWith(
        expect.objectContaining({ flagTypes: [], includeResolved: false }),
        expect.anything(),
      );
    });

    it('5. rejects an unknown type with 400, without calling the service', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags?type=OUTDTAED`);

      expect(res.status).toBe(400);
      expect(fx.stubs.document.listDocumentFlags).not.toHaveBeenCalled();
    });

    it('5b. **rejects `searchTerm` the same way it rejects an unknown type**', async () => {
      // known-gaps #6. `ListDocumentFlagsQueryDto` extended
      // `SearchPaginationDto` and nothing filtered on the term — a worklist
      // narrowed by `?searchTerm=` came back whole and read as "no other
      // matches exist". Every filter on this route is typed, and test 5 above
      // already refuses an unknown flag type rather than dropping it; a
      // free-text parameter that is silently ignored is the same failure with a
      // friendlier face.
      //
      // Part of the pre-client clearing — see `PaginationDto`.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags?searchTerm=stale`);

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('searchTerm');
      expect(fx.stubs.document.listDocumentFlags).not.toHaveBeenCalled();
    });

    it('6. requires document.read', async () => {
      // A flag names somebody's document as stale, unread or redundant. That is
      // a judgment about their work, and it belongs with the people who curate
      // the knowledge base rather than with every member.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: [],
      }).get(`${API}/documents/flags`);

      expect(res.status).toBe(403);
    });

    it('7. carries the document TITLE through to the client', async () => {
      stubFlags([wireFlag({ documentTitle: 'Expense policy 2019' })]);

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags`);

      expect(res.body.data.items[0].documentTitle).toBe('Expense policy 2019');
      // Absent on a rule-raised flag, and that is different from zero.
      expect(res.body.data.items[0].confidenceScore).toBeNull();
    });

    it('**8. an OPEN flag reports resolution fields as null, not missing**', async () => {
      // The live defect this closed: before the resolution columns reached the
      // wire, a resolved row and an open one were byte-identical.
      stubFlags([wireFlag()]);

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags`);

      const flag = res.body.data.items[0];
      expect(flag).toHaveProperty('resolvedAt', null);
      expect(flag).toHaveProperty('resolvedById', null);
      expect(flag).toHaveProperty('resolution', null);
      expect(flag).toHaveProperty('resolutionComment', null);
    });

    it('9. a RESOLVED flag carries who, when and why', async () => {
      const resolverId = faker.string.uuid();
      stubFlags([
        wireFlag({
          resolvedAt: timestamp(),
          resolvedById: resolverId,
          resolution:
            ProtoDocumentFlagResolution.DOCUMENT_FLAG_RESOLUTION_DISMISSED,
          resolutionComment: 'seasonal, not stale',
        }),
      ]);

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags`);

      const flag = res.body.data.items[0];
      expect(flag.resolution).toBe('DISMISSED');
      expect(flag.resolvedById).toBe(resolverId);
      expect(flag.resolutionComment).toBe('seasonal, not stale');
      expect(flag.resolvedAt).not.toBeNull();
    });

    it('10. forwards ?severity= and ?documentId= as the service reads them', async () => {
      stubFlags([]);
      const target = faker.string.uuid();

      await authenticatedAgent(fx.app, { permissionCodes: ['document.read'] })
        .get(`${API}/documents/flags`)
        .query({ severity: 'WARNING', documentId: target });

      const [[request]] = fx.stubs.document.listDocumentFlags.mock.calls;
      expect(request).toMatchObject({
        severity: ProtoDocumentFlagSeverity.DOCUMENT_FLAG_SEVERITY_WARNING,
        documentId: target,
      });
    });
  });

  describe('GET /documents/flags/:flagId', () => {
    it('1. returns the flag, mapped', async () => {
      fx.stubs.document.getDocumentFlag.mockReturnValue(
        of(wireFlag({ resolutionComment: 'seasonal' })),
      );

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags/${faker.string.uuid()}`);

      expect(res.status).toBe(200);
      expect(res.body.data.documentTitle).toBe('2019 Expense Policy');
      expect(res.body.data.resolutionComment).toBe('seasonal');
    });

    it('2. REJECTS a non-UUID flag id before reaching the peer', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).get(`${API}/documents/flags/not-a-uuid`);

      expect(res.status).toBe(400);
      expect(fx.stubs.document.getDocumentFlag).not.toHaveBeenCalled();
    });

    it('3. requires document.read', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: [],
      }).get(`${API}/documents/flags/${faker.string.uuid()}`);

      expect(res.status).toBe(403);
    });
  });

  describe('POST /documents/flags/:flagId/{dismiss,fixed,replaced}', () => {
    const stubResolve = () =>
      fx.stubs.document.resolveDocumentFlag.mockReturnValue(
        of(
          wireFlag({
            resolvedAt: timestamp(),
            resolvedById: faker.string.uuid(),
            resolution:
              ProtoDocumentFlagResolution.DOCUMENT_FLAG_RESOLUTION_DISMISSED,
          }),
        ),
      );

    it.each([
      [
        'dismiss',
        ProtoDocumentFlagResolution.DOCUMENT_FLAG_RESOLUTION_DISMISSED,
      ],
      ['fixed', ProtoDocumentFlagResolution.DOCUMENT_FLAG_RESOLUTION_FIXED],
      [
        'replaced',
        ProtoDocumentFlagResolution.DOCUMENT_FLAG_RESOLUTION_DOCUMENT_REPLACED,
      ],
    ])(
      '**1. /%s sends its OWN resolution — the route decides, not the body**',
      async (route, expected) => {
        // One RPC behind three routes, so the mapping from path to enum is the
        // only thing keeping them apart.
        stubResolve();
        const flagId = faker.string.uuid();

        const res = await authenticatedAgent(fx.app, {
          permissionCodes: ['document.update'],
        })
          .post(`${API}/documents/flags/${flagId}/${route}`)
          .send({ comment: 'a reason' });

        expect(res.status).toBe(200);
        const [[request]] = fx.stubs.document.resolveDocumentFlag.mock.calls;
        expect(request).toMatchObject({
          id: flagId,
          resolution: expected,
          comment: 'a reason',
        });
      },
    );

    it('**2. REJECTS a comment over the cap rather than truncating it**', async () => {
      // The deliberate opposite of `error_log`, which is truncated on the way
      // out. Silently keeping half a person's reason loses the half that
      // mattered; refusing tells them to shorten it.
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      })
        .post(`${API}/documents/flags/${faker.string.uuid()}/dismiss`)
        .send({ comment: 'x'.repeat(MAX_FLAG_RESOLUTION_COMMENT_LENGTH + 1) });

      expect(res.status).toBe(400);
      expect(fx.stubs.document.resolveDocumentFlag).not.toHaveBeenCalled();
    });

    it('3. accepts a comment exactly at the cap', async () => {
      stubResolve();

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      })
        .post(`${API}/documents/flags/${faker.string.uuid()}/dismiss`)
        .send({ comment: 'x'.repeat(MAX_FLAG_RESOLUTION_COMMENT_LENGTH) });

      expect(res.status).toBe(200);
    });

    it('**3b. a comment at the cap with trailing whitespace is ACCEPTED**', async () => {
      // `@MaxLength` measures what the transform produced, and transforms run
      // first — so without `trimIfString` this is a 400 whose cause the caller
      // cannot see: the comment they typed is exactly at the limit.
      stubResolve();

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.update'],
      })
        .post(`${API}/documents/flags/${faker.string.uuid()}/dismiss`)
        .send({
          comment: `${'x'.repeat(MAX_FLAG_RESOLUTION_COMMENT_LENGTH)}\n  `,
        });

      expect(res.status).toBe(200);
      // Forwarded TRIMMED, so the stored reason has no stray whitespace.
      const [[request]] = fx.stubs.document.resolveDocumentFlag.mock.calls;
      expect(request.comment).toHaveLength(MAX_FLAG_RESOLUTION_COMMENT_LENGTH);
    });

    it('4. requires document.update, not document.read', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      })
        .post(`${API}/documents/flags/${faker.string.uuid()}/fixed`)
        .send({});

      expect(res.status).toBe(403);
      expect(fx.stubs.document.resolveDocumentFlag).not.toHaveBeenCalled();
    });

    it('5. a missing comment reaches the peer as undefined, not empty string', async () => {
      // `fixed` needs no reason, and '' would be stored as a comment nobody
      // wrote.
      stubResolve();

      await authenticatedAgent(fx.app, { permissionCodes: ['document.update'] })
        .post(`${API}/documents/flags/${faker.string.uuid()}/fixed`)
        .send({});

      const [[request]] = fx.stubs.document.resolveDocumentFlag.mock.calls;
      expect(request.comment).toBeUndefined();
    });
  });

  describe('DELETE /documents/flags/:flagId', () => {
    it('4. answers 204 with no body', async () => {
      fx.stubs.document.deleteDocumentFlag.mockReturnValue(
        of({ deleted: true }),
      );
      const flagId = faker.string.uuid();

      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.delete'],
      }).delete(`${API}/documents/flags/${flagId}`);

      expect(res.status).toBe(204);
      expect(res.body).toEqual({});

      const [[request]] = fx.stubs.document.deleteDocumentFlag.mock.calls;
      expect(request).toMatchObject({ id: flagId });
    });

    it('**5. `document.read` is not enough to delete a flag**', async () => {
      const res = await authenticatedAgent(fx.app, {
        permissionCodes: ['document.read'],
      }).delete(`${API}/documents/flags/${faker.string.uuid()}`);

      expect(res.status).toBe(403);
      expect(fx.stubs.document.deleteDocumentFlag).not.toHaveBeenCalled();
    });
  });
});
