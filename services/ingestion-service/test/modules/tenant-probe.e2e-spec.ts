import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PERMISSION_CODES } from '@synapsedesk/contracts';
import { pageRequest } from '@synapsedesk/grpc-proto/testing/page';
import {
  scopedAuth,
  type Holdings,
} from '@synapsedesk/grpc-proto/testing/scoped-auth';
import {
  CLEAN,
  controllerCall,
  type IdTakingMethod,
  idTakingMethods,
  probeCall,
  superAdminReach,
  snapshot,
  tenantIdentifiers,
  wireRequest,
} from '@synapsedesk/grpc-proto/testing/tenant-probe';
import { memberContext, superAdminContext } from '@synapsedesk/testing/context';
import { E2eFixture, bootstrapE2eTest } from '../utils/bootstrap';
import {
  buildTenant,
  createChunks,
  createFlag,
  createIngestionJob,
  createScopedDocument,
} from '../factories';
import { DocumentsGrpcController } from '../../src/modules/documents/documents-grpc.controller';
import { AiLedgerGrpcController } from '../../src/modules/ai-ledger/ai-ledger-grpc.controller';
import { PlatformGrpcController } from '../../src/modules/platform/platform-grpc.controller';
import { AuthReferenceService } from '../../src/modules/auth-client/auth-reference.service';

/**
 * **The cross-tenant probe**: every RPC that takes an id, called by tenant
 * B's most privileged member on tenant A's ids, answers as it does for an id
 * that doesn't exist, names nothing of A's, and leaves A's rows as they were.
 *
 * The RPC list comes from the proto files (`idTakingMethods`), and the first
 * row holds this table to it: a new id-taking RPC fails here until it says
 * how to call it.
 */
describe('Cross-tenant probe: ingestion-service (e2e)', () => {
  let fx: E2eFixture;
  let controllers: Record<string, object>;

  const B = buildTenant();
  const asB = memberContext(
    { id: B.userId, organizationId: B.organizationId },
    [...PERMISSION_CODES],
    { departmentIds: [B.departmentId] },
  );

  type A = Awaited<ReturnType<typeof seedA>>;

  /**
   * What each tenant holds, as auth-service knows it. auth-service isn't
   * running here, and a call that dies on it answers the same for A's ids and
   * missing ones, which the probe would read as clean without reaching the
   * check; `scopedAuth` answers as auth scopes them instead.
   */
  const holdings: Holdings = new Map([
    [
      B.organizationId,
      { users: new Set([B.userId]), departments: new Set([B.departmentId]) },
    ],
  ]);

  /** Tenant A with one of everything this service stores. */
  async function seedA() {
    const tenant = buildTenant();
    holdings.set(tenant.organizationId, {
      users: new Set([tenant.userId]),
      departments: new Set([tenant.departmentId, tenant.otherDepartmentId]),
    });
    const document = await createScopedDocument(
      fx.prisma,
      tenant,
      [tenant.departmentId],
      {
        status: 'INDEXED',
      },
    );
    await createChunks(fx.prisma, document, 1, [tenant.departmentId]);
    const chunk = await fx.prisma.documentChunk.findFirstOrThrow({
      where: { documentId: document.id },
    });
    const flag = await createFlag(fx.prisma, document);
    const job = await createIngestionJob(fx.prisma, tenant, document.id, {
      status: 'FAILED',
    });
    const ticket = randomUUID();
    const generation = await fx.prisma.aiGeneration.create({
      data: {
        organizationId: tenant.organizationId,
        ticketId: ticket,
        purpose: 'DRAFT',
        modelName: 'model-a',
        retrievedChunkIds: [chunk.id],
        citedChunkIds: [chunk.id],
      },
    });
    await fx.prisma.aiGenerationDailyStat.create({
      data: {
        organizationId: tenant.organizationId,
        day: new Date('2026-11-01'),
        purpose: 'DRAFT',
        modelName: 'model-a',
        generations: 1,
      },
    });
    await fx.prisma.limitAlertGeneration.create({
      data: {
        organizationId: tenant.organizationId,
        dimension: 'STORAGE',
        generation: 1,
      },
    });

    return {
      ...tenant,
      document: document.id,
      objectPath: document.fileUrl,
      chunk: chunk.id,
      flag: flag.id,
      job: job.id,
      ticket,
      generation: generation.id,
    };
  }

  type Row =
    | {
        build: (a: A) => Record<string, unknown>;
        /** The finding this row holds as a known failure until the scoped client closes it. */
        knownFailure?: string;
      }
    | { exempt: string };

  const byId = (a: A) => ({ id: a.document });

  /** How to call each id-taking RPC with A's ids. */
  const PROBE: Record<string, Row> = {
    'DocumentService/ListDocumentsByIds': {
      build: (a) => ({ documentIds: [a.document] }),
    },
    'DocumentService/ListDocumentChunksByIds': {
      build: (a) => ({ chunkIds: [a.chunk] }),
    },
    'DocumentService/PresignDocument': {
      build: (a) => ({
        contentType: 'application/pdf',
        sizeBytes: 1024,
        fileName: 'handbook.pdf',
        replaceDocumentId: a.document,
      }),
    },
    'DocumentService/ConfirmDocument': {
      build: (a) => ({
        objectPath: a.objectPath,
        title: 'B’s copy',
        isOrganizationWide: false,
        departmentIds: [a.departmentId],
        fileName: 'handbook.pdf',
      }),
    },
    'DocumentService/ListDocuments': {
      build: (a) => ({
        page: pageRequest(),
        departmentId: a.departmentId,
        includeDeleted: true,
      }),
    },
    'DocumentService/GetDocument': { build: byId },
    'DocumentService/UpdateDocument': {
      build: (a) => ({
        id: a.document,
        title: 'B was here',
        isOrganizationWide: true,
      }),
    },
    'DocumentService/DeleteDocument': { build: byId },
    'DocumentService/RestoreDocument': { build: byId },
    'DocumentService/DownloadDocument': { build: byId },
    'DocumentService/ReindexDocument': { build: byId },
    'DocumentService/ReplaceDocument': {
      build: (a) => ({ id: a.document, objectPath: a.objectPath }),
    },
    'DocumentService/ListDocumentDepartments': { build: byId },
    'DocumentService/SetDocumentDepartments': {
      build: (a) => ({ id: a.document, departmentIds: [a.departmentId] }),
    },
    'DocumentService/ListDocumentChunks': {
      build: (a) => ({ documentId: a.document, page: pageRequest() }),
    },
    'DocumentService/GetDocumentChunk': {
      build: (a) => ({ documentId: a.document, chunkId: a.chunk }),
    },
    'DocumentService/ListDocumentFlags': {
      build: (a) => ({
        documentId: a.document,
        includeResolved: true,
        page: pageRequest(),
      }),
    },
    'DocumentService/GetDocumentFlag': { build: (a) => ({ id: a.flag }) },
    'DocumentService/GetKnowledgeArticle': {
      build: (a) => ({ id: a.document, page: pageRequest() }),
    },
    'DocumentService/ResolveDocumentFlag': {
      build: (a) => ({ id: a.flag, resolution: 1, comment: 'B was here' }),
    },
    'DocumentService/DeleteDocumentFlag': { build: (a) => ({ id: a.flag }) },
    // The id is ignored: the usage read is the caller's own tenant's.
    'DocumentService/GetStorageUsage': { build: byId },
    'DocumentService/ListIngestionJobs': {
      build: (a) => ({ documentId: a.document, page: pageRequest() }),
    },
    'DocumentService/GetIngestionJob': { build: (a) => ({ id: a.job }) },
    'DocumentService/RetryIngestionJob': { build: (a) => ({ id: a.job }) },
    'DocumentService/CancelIngestionJob': { build: (a) => ({ id: a.job }) },
    'DocumentService/ListDocumentIngestionJobs': { build: byId },
    'AiLedgerService/RecordGeneration': {
      // System callers only, and the tenant is the request field: B naming A's
      // tenant is refused. (A system caller citing another tenant's chunk is
      // the ledger's own row: the chunk is dropped.)
      build: (a) => ({
        organizationId: a.organizationId,
        userId: a.userId,
        ticketId: a.ticket,
        purpose: 'DRAFT',
        modelName: 'model-b',
        status: 'SUCCESS',
        retrievedChunkIds: [a.chunk],
        citedChunkIds: [a.chunk],
        generationId: randomUUID(),
        occurredAt: { seconds: Math.floor(Date.now() / 1000), nanos: 0 },
      }),
    },
    'AiLedgerService/RecordTranscription': {
      // System callers only, and the tenant is the request field: B naming A's
      // tenant is refused.
      build: (a) => ({
        organizationId: a.organizationId,
        userId: a.userId,
        surface: 'ASK',
        durationMs: 3_000,
        language: 'en',
        transcriptionId: randomUUID(),
        occurredAt: { seconds: Math.floor(Date.now() / 1000), nanos: 0 },
      }),
    },
    'AiLedgerService/RecordGenerationOutcome': {
      build: (a) => ({
        generationId: a.generation,
        resultingMessageId: randomUUID(),
        sentText: 'x',
        ticketId: a.ticket,
      }),
    },
    'IngestionPlatformService/GetPlatformUsage': {
      build: (a) => ({ organizationIds: [a.organizationId] }),
    },
  };

  const methods = idTakingMethods('ingestion');

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    controllers = {
      DocumentService: fx.moduleRef.get(DocumentsGrpcController),
      AiLedgerService: fx.moduleRef.get(AiLedgerGrpcController),
      IngestionPlatformService: fx.moduleRef.get(PlatformGrpcController),
    };

    const authReference = fx.moduleRef.get(AuthReferenceService);
    Reflect.set(
      authReference,
      'departmentService',
      scopedAuth(holdings).departmentService,
    );
    // The quota is the caller's own organization's, by construction: it only
    // has to answer.
    jest
      .spyOn(authReference, 'getStorageLimitBytes')
      .mockResolvedValue(1024 * 1024 * 1024);
  });

  afterAll(async () => fx.close());

  beforeEach(async () => fx.reset());

  /** A's world for one row: A seeded, A's identifiers, and the request on A's ids. */
  const setUp = async (name: string, method: IdTakingMethod) => {
    const a = await seedA();
    // A's rows here, plus values that are A's data without being ids.
    const local = new Set([
      ...tenantIdentifiers(await snapshot(fx.prisma), a.organizationId),
      a.objectPath,
    ]);
    const foreign = new Set([a.userId, a.departmentId, a.ticket]);
    const row = PROBE[name] as { build: (a: A) => Record<string, unknown> };

    return { local, foreign, request: wireRequest(method, row.build(a)) };
  };

  it('**no row is a known failure**: every cross-tenant reach found here is closed', () => {
    expect(
      Object.keys(PROBE).filter((name) => 'knownFailure' in PROBE[name]),
    ).toEqual([]);
  });

  it('**every id-taking RPC has a row**, and no row names an RPC that is gone', () => {
    expect(Object.keys(PROBE).sort()).toEqual(
      methods.map((m) => m.name).sort(),
    );
  });

  const probe = async (name: string, method: IdTakingMethod) => {
    const { request, local, foreign } = await setUp(name, method);

    const report = await probeCall({
      request,
      call: controllerCall(controllers, name, asB),
      local,
      foreign,
      prisma: fx.prisma,
    });

    expect(report).toEqual({
      ...CLEAN,
      onA: report.onA,
      onMissing: report.onMissing,
    });
  };

  it.each(
    methods
      .filter((method) => 'build' in PROBE[method.name])
      .map((method) => [method.name, method] as const),
  )(
    '**%s** as tenant B on A’s ids: answers as for a missing id, names nothing of A’s, changes nothing of A’s',
    probe,
  );
  /**
   * **What a Super Admin gets** on each id-taking RPC, called through the
   * tenant route with no tenant, as the gateway lets a Super Admin do. The
   * scoped client refuses one (`FAILED_PRECONDITION`, "use the platform
   * API"); a row with any other outcome says why. A change to who a Super
   * Admin reaches fails a row.
   *
   * `PROBE_RECORD=<file>` writes each outcome to the file instead.
   */
  const SUPER_ADMIN: Record<string, string> = {
    'AiLedgerService/RecordGeneration': 'refused PERMISSION_DENIED',
    'AiLedgerService/RecordGenerationOutcome': 'refused FAILED_PRECONDITION',
    'AiLedgerService/RecordTranscription': 'refused PERMISSION_DENIED',
    'DocumentService/CancelIngestionJob': 'refused FAILED_PRECONDITION',
    'DocumentService/ConfirmDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/DeleteDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/DeleteDocumentFlag': 'refused FAILED_PRECONDITION',
    'DocumentService/DownloadDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/GetDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/GetDocumentChunk': 'refused FAILED_PRECONDITION',
    'DocumentService/GetDocumentFlag': 'refused FAILED_PRECONDITION',
    'DocumentService/GetIngestionJob': 'refused FAILED_PRECONDITION',
    'DocumentService/GetKnowledgeArticle': 'refused FAILED_PRECONDITION',
    'DocumentService/GetStorageUsage': 'refused FAILED_PRECONDITION',
    'DocumentService/ListDocumentChunks': 'refused FAILED_PRECONDITION',
    'DocumentService/ListDocumentChunksByIds': 'refused FAILED_PRECONDITION',
    'DocumentService/ListDocumentDepartments': 'refused FAILED_PRECONDITION',
    'DocumentService/ListDocumentFlags': 'refused FAILED_PRECONDITION',
    'DocumentService/ListDocumentIngestionJobs': 'refused FAILED_PRECONDITION',
    'DocumentService/ListDocuments': 'refused FAILED_PRECONDITION',
    'DocumentService/ListDocumentsByIds': 'refused FAILED_PRECONDITION',
    'DocumentService/ListIngestionJobs': 'refused FAILED_PRECONDITION',
    'DocumentService/PresignDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/ReindexDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/ReplaceDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/ResolveDocumentFlag': 'refused FAILED_PRECONDITION',
    'DocumentService/RestoreDocument': 'refused FAILED_PRECONDITION',
    'DocumentService/RetryIngestionJob': 'refused FAILED_PRECONDITION',
    'DocumentService/SetDocumentDepartments': 'refused FAILED_PRECONDITION',
    'DocumentService/UpdateDocument': 'refused FAILED_PRECONDITION',
    'IngestionPlatformService/GetPlatformUsage':
      'answers: a platform RPC; a Super Admin is who it serves',
  };
  const asSuperAdmin = () => superAdminContext();

  it('**every id-taking RPC has a Super Admin expectation**', () => {
    if (process.env.PROBE_RECORD) return;
    expect(Object.keys(SUPER_ADMIN).sort()).toEqual(
      methods
        .filter((method) => 'build' in PROBE[method.name])
        .map((method) => method.name)
        .sort(),
    );
  });

  it.each(
    methods
      .filter((method) => 'build' in PROBE[method.name])
      .map(
        (method) =>
          [
            method.name,
            SUPER_ADMIN[method.name] ?? 'unrecorded',
            method,
          ] as const,
      ),
  )(
    '**%s** as a Super Admin on A’s ids: %s',
    async (name, expected, method) => {
      const { request, local, foreign } = await setUp(name, method);

      const reached = await superAdminReach({
        request,
        call: controllerCall(controllers, name, asSuperAdmin()),
        local,
        foreign,
        prisma: fx.prisma,
      });

      if (process.env.PROBE_RECORD) {
        appendFileSync(
          process.env.PROBE_RECORD,
          `${JSON.stringify([name, reached])}\n`,
        );
        return;
      }
      expect(reached).toBe(expected.split(':')[0]);
    },
  );
});
