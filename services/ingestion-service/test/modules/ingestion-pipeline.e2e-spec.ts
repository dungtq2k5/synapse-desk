import {
  AiGenerationPurpose,
  CONFLICT_CHECK_QUEUE,
  DocumentFlagResolution,
  DocumentFlagSeverity,
  DocumentFlagType,
  DOCUMENT_PATTERNS,
  DocumentStatus,
  EMBEDDING_BATCH_SIZE,
  EMBEDDING_MODEL,
  IngestionErrorCode,
  IngestionJobStatus,
  IngestionStage,
  IngestionWaitingReason,
  MAX_CHUNKS_PER_DOCUMENT,
  MAX_OFFICE_DECOMPRESSED_BYTES,
  UNKNOWN_EXTENSION,
  QDRANT_PAYLOAD_FIELDS,
  SupersededReason,
  quotaCounterKey,
  asDocumentFileType,
} from '@synapsedesk/contracts';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { Queue } from 'bullmq';
import { getQueueToken } from '@nestjs/bullmq';
import { waitFor } from '@synapsedesk/testing/wait';
import {
  BUDGET_MICROS,
  CYCLE_START,
  E2eFixture,
  bootstrapE2eTest,
  buildPdf,
  deflateRepeated,
  zipOf,
} from '../utils';
import {
  buildTenant,
  createChunks,
  createDocument,
  createFlag,
  TenantFixture,
} from '../factories';
import { memberContext } from '../utils/context';
import { INGESTION_OUTCOMES } from '../../src/common/configs/ingestion.config';
import { DocumentChunkerService } from '../../src/modules/ingestion/document-chunker.service';
import {
  EMBEDDING_RATE_LIMIT_WAITS,
  IngestionProcessor,
} from '../../src/modules/ingestion/ingestion.processor';
import { RateLimited } from '../../src/modules/embeddings/embedding.contract';
import { DocumentEventPublisher } from '../../src/modules/events/document-event.publisher';
import { DocumentFlagsService } from '../../src/modules/document-flags/document-flags.service';
import { OcrService } from '../../src/modules/ingestion/ocr.service';
import {
  ChunkPoint,
  QdrantService,
} from '../../src/modules/qdrant/qdrant.service';
import { QuotaReconciliationJob } from '../../src/modules/scheduled/quota-reconciliation.job';
import { PrismaService } from '../../src/modules/prisma/prisma.service';
import { StorageReferenceService } from '../../src/modules/storage-client/storage-reference.service';
import { AuthReferenceService } from '../../src/modules/auth-client/auth-reference.service';
import { QUOTA_REDIS } from '../../src/modules/ai-ledger/quota-counter.service';
import { faultInjector } from '@synapsedesk/testing/fault';
import { AiLedgerService } from '../../src/modules/ai-ledger/ai-ledger.service';
import { ScopeWriterService } from '../../src/modules/ingestion/scope-writer.service';
import { IngestionJobsService } from '../../src/modules/ingestion-jobs/ingestion-jobs.service';
import { PlatformUsageService } from '../../src/modules/platform/platform.service';
import { IngestionQueueService } from '../../src/modules/ingestion/ingestion-queue.service';
import type { EmbeddingInput } from '../../src/modules/embeddings/embedding.contract';

describe('The ingestion pipeline (e2e)', () => {
  // Every injected fault in this file is registered here and restored in an
  // `afterEach` that runs whether the test passed, failed or threw.
  const faults = faultInjector();

  let fx: E2eFixture;
  let processor: IngestionProcessor;
  let documentFlags: DocumentFlagsService;
  let qdrant: QdrantService;
  let redis: Redis;

  let downloadObject: jest.SpyInstance;
  let getAiEntitlement: jest.SpyInstance;

  let tenant: TenantFixture;
  let chunker: DocumentChunkerService;

  /** One chunk past the ceiling — the smallest input that breaches it. */
  const oversizedChunks = () =>
    Array.from({ length: MAX_CHUNKS_PER_DOCUMENT + 1 }, (_, index) => ({
      content: `chunk ${index}`,
      chunkIndex: index,
      pageNumber: 1,
      headingPath: [],
      tokenCount: 20,
    }));

  /**
   * A markdown document with real headings, so the chunker's structure pass has
   * something to split on and the chunks carry a heading path a citation could
   * name.
   */
  const markdownFixture = (sections: number): Buffer => {
    const body = Array.from({ length: sections }, (_, index) =>
      [
        `## Section ${index + 1}`,
        '',
        `This section covers policy area ${index + 1}. `.repeat(20),
        '',
        `### Subsection ${index + 1}.1`,
        '',
        `Detailed guidance for area ${index + 1} follows here. `.repeat(20),
        '',
      ].join('\n'),
    ).join('\n');

    return Buffer.from(`# Employee Handbook\n\n${body}`, 'utf8');
  };

  /** Creates the document + its job row, as `confirmDocument` would. */
  const queueDocument = async (
    overrides: Parameters<typeof createDocument>[2] = {},
  ) => {
    const document = await createDocument(fx.prisma, tenant, {
      fileType: 'md',
      ...overrides,
    });
    const job = await fx.prisma.ingestionJob.create({
      data: {
        organizationId: tenant.organizationId,
        documentId: document.id,
        bullmqJobId: '',
        status: IngestionJobStatus.QUEUED,
      },
    });

    return {
      organizationId: tenant.organizationId,
      documentId: document.id,
      ingestionJobId: job.id,
      objectPath: document.fileUrl,
      fileType: asDocumentFileType(document.fileType),
    };
  };

  /**
   * A SECOND attempt at the same document — the row `retry` and `reindex`
   * create.
   *
   * Re-running `process()` with the original job id proves nothing once that
   * job is `COMPLETED`: `setJobStatus` refuses a terminal row and the run
   * returns `CANCELLED` before touching anything. Every "runs twice" assertion
   * in this file needs a runnable job, and a fresh row is what the two routes
   * that re-run a document actually produce.
   */
  const requeue = async (data: Awaited<ReturnType<typeof queueDocument>>) => {
    const job = await fx.prisma.ingestionJob.create({
      data: {
        organizationId: data.organizationId,
        documentId: data.documentId,
        bullmqJobId: '',
        status: IngestionJobStatus.QUEUED,
      },
    });

    return { ...data, ingestionJobId: job.id };
  };

  beforeAll(async () => {
    fx = await bootstrapE2eTest();
    processor = fx.moduleRef.get(IngestionProcessor);
    chunker = fx.moduleRef.get(DocumentChunkerService);
    documentFlags = fx.moduleRef.get(DocumentFlagsService);
    qdrant = fx.moduleRef.get(QdrantService);
    redis = fx.moduleRef.get<Redis>(QUOTA_REDIS);

    // storage-service is not running for this suite. The BYTES are the thing
    // under test's input, so controlling them directly is both simpler and
    // more precise than uploading a fixture to an emulator first.
    downloadObject = jest.spyOn(
      fx.moduleRef.get(StorageReferenceService),
      'downloadObject',
    );

    // Nor is auth-service. The entitlement is the variable the budget tests
    // want to control anyway.
    getAiEntitlement = jest.spyOn(
      fx.moduleRef.get(AuthReferenceService),
      'getAiEntitlement',
    );
  });

  beforeEach(async () => {
    await fx.reset();
    await redis.flushdb();
    jest.clearAllMocks();
    fx.embeddings.reset();

    downloadObject.mockResolvedValue(markdownFixture(2));
    getAiEntitlement.mockResolvedValue({
      budgetMicros: BUDGET_MICROS,
      billingCycleStart: CYCLE_START,
    });

    tenant = buildTenant();
  });

  afterAll(async () => {
    await fx.close();
  });

  afterEach(async () => {
    // Qdrant is shared with rag-service's suite and lives outside the database
    // TRUNCATE, so points survive `reset()` unless something removes them.
    // Left behind, they accumulate across runs and eventually make a count
    // assertion fail for reasons that have nothing to do with the test.
    const documents = await fx.prisma.document.findMany({
      select: { id: true, organizationId: true },
    });
    for (const document of documents) {
      await qdrant.deleteDocumentPoints(document.id, document.organizationId);
    }
  });

  describe('the happy path', () => {
    it('1. Walks every status to COMPLETED', async () => {
      const data = await queueDocument();

      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });

      expect(job.status).toBe(IngestionJobStatus.COMPLETED);
      expect(job.processedAt).not.toBeNull();
      expect(job.errorLog).toBeNull();
      expect(document.status).toBe(DocumentStatus.INDEXED);
    });

    it('1b. Queues a conflict check once the new version is live', async () => {
      const data = await queueDocument();

      await processor.process(data);

      const queue = fx.moduleRef.get<Queue>(
        getQueueToken(CONFLICT_CHECK_QUEUE),
      );
      const job = await queue.getJob(`conflicts-${data.documentId}`);
      expect(job?.data).toEqual({ documentId: data.documentId });
    });

    it('2. Writes chunks carrying the HEADING PATH, which is what a citation names', async () => {
      const data = await queueDocument();

      await processor.process(data);

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
        orderBy: { chunkIndex: 'asc' },
      });

      expect(chunks.length).toBeGreaterThan(1);
      // The path, not just the nearest heading. "### Subsection 1.1" alone is
      // nearly as ambiguous as nothing; under "## Section 1" it is located.
      expect(
        chunks.some((chunk) =>
          chunk.contentText.includes('Section 1 › Subsection 1.1'),
        ),
      ).toBe(true);
    });

    it('3. Carries all four SCOPE columns onto every chunk', async () => {
      // The precondition for the lexical arm's half of the boundary. A chunk
      // with a NULL organization_id is a chunk no tenant filter excludes —
      // this test guards the precondition, not the filter.
      const data = await queueDocument({
        isOrganizationWide: false,
        departmentLinks: { create: [{ departmentId: tenant.departmentId }] },
      });

      await processor.process(data);

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
      });

      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        expect(chunk.organizationId).toBe(tenant.organizationId);
        expect(chunk.isOrganizationWide).toBe(false);
        expect(chunk.departmentIds).toEqual([tenant.departmentId]);
        expect(chunk.isDeleted).toBe(false);
      }
    });

    it('4. Gives every Qdrant point the SAME four payload fields', async () => {
      // The filter is worthless if the payload is missing:
      // a filter excludes nothing by a field it cannot see, so an omission
      // here is a cross-tenant disclosure with no failing query anywhere.
      const data = await queueDocument({
        isOrganizationWide: false,
        departmentLinks: { create: [{ departmentId: tenant.departmentId }] },
      });

      await processor.process(data);

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
      });
      const points = await qdrant.retrieve(
        chunks.map((chunk) => chunk.vectorPointId!),
      );

      expect(points).toHaveLength(chunks.length);
      for (const point of points) {
        expect(point.payload?.[QDRANT_PAYLOAD_FIELDS.organizationId]).toBe(
          tenant.organizationId,
        );
        expect(point.payload?.[QDRANT_PAYLOAD_FIELDS.isOrganizationWide]).toBe(
          false,
        );
        expect(point.payload?.[QDRANT_PAYLOAD_FIELDS.departmentIds]).toEqual([
          tenant.departmentId,
        ]);
        expect(point.payload?.[QDRANT_PAYLOAD_FIELDS.isDeleted]).toBe(false);
        expect(point.payload?.[QDRANT_PAYLOAD_FIELDS.chunkId]).toBeDefined();
      }
    });

    it('5. Embeds through the model the SETTINGS LAYER resolved', async () => {
      // Not a literal typed at the call site, asserted rather
      // than assumed, because the whole layer is worthless if one caller
      // bypasses it.
      const data = await queueDocument();

      await processor.process(data);

      expect(fx.embeddings.calls.length).toBeGreaterThan(0);
      for (const call of fx.embeddings.calls) {
        expect(call.model).toBe(EMBEDDING_MODEL);
      }
    });

    it('6. **A document with NO extractable text FAILS, with a reason**', async () => {
      // This asserted the opposite once: zero chunks reported
      // INDEXED, on the reasoning that FAILED "would send someone hunting for
      // a bug". That holds for a generic failure and not for a NAMED one.
      //
      // The tenant-visible consequence was the problem. A Knowledge Manager
      // uploads a scanned handbook, the system reports it indexed, and it
      // returns nothing in search forever — with the only evidence in a log
      // line they will never see. A log is not a feedback channel to the
      // person who caused the problem.
      downloadObject.mockResolvedValue(Buffer.from('tiny', 'utf8'));
      const data = await queueDocument();

      // **REFUSED, not a throw**, and the distinction is the point: the verdict
      // is decided by the document's own bytes, so `attempts: 3` would re-run
      // the parse and OCR twice more to reach it again. The tenant-visible
      // outcome below is identical either way — which is exactly why nothing
      // caught the waste until someone read the arm.
      await expect(processor.process(data)).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.status).toBe(IngestionJobStatus.FAILED);
      // **The reason lands on the JOB ROW**, which is what RDM Table 20 exists
      // for: a stuck document is diagnosable by someone looking at the
      // document, not by someone who knows to grep a container's stdout.
      expect(job.errorLog).toMatch(/no extractable text/i);
      // The code and stage a reader acts on: the parse found nothing.
      expect(job.errorCode).toBe(IngestionErrorCode.NO_READABLE_TEXT);
      expect(job.failedStage).toBe(IngestionStage.PARSING);

      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });
      expect(document.status).toBe(DocumentStatus.FAILED);
    });

    it('6b. **a .docx that inflates past the ceiling is REFUSED, naming why**', async () => {
      // Known gap 17. A few hundred KB of zipped XML that would inflate past
      // 256 MiB: refused before mammoth opens it, once, as a deterministic
      // verdict on the bytes.
      const chunk = Buffer.from('<w:p/>'.repeat(200_000));
      const bomb = await deflateRepeated(
        chunk,
        Math.ceil(MAX_OFFICE_DECOMPRESSED_BYTES / chunk.length) + 16,
      );
      downloadObject.mockResolvedValue(
        zipOf([{ name: 'word/document.xml', entry: bomb }]),
      );
      const data = await queueDocument({ fileType: 'docx' });

      await expect(processor.process(data)).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.status).toBe(IngestionJobStatus.FAILED);
      expect(job.errorCode).toBe(IngestionErrorCode.TOO_LARGE_WHEN_OPENED);
      expect(job.failedStage).toBe(IngestionStage.PARSING);
      expect(job.errorLog).toMatch(/expands to more than 256 MB when opened/);
    }, 60_000);

    it('6a. **a PDF OCR could not read names LANGUAGE as the cause**', async () => {
      // And the message changed because the system did. It used to
      // end "run OCR on it first", which stops making sense once we run OCR
      // ourselves: by the time a PDF reaches this error every image page has
      // been rasterized and read and still produced nothing.
      //
      // Language is what remains actionable — it is the one input the uploader
      // controls, and tesseract given the wrong one does not fail, it returns
      // confident nonsense that falls below the chunker's minimum.
      downloadObject.mockResolvedValue(await buildPdf([' ']));
      const data = await queueDocument({ fileType: 'pdf' });

      await expect(processor.process(data)).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.errorLog).toMatch(/language/i);
      // The advice that no longer applies is gone, not merely supplemented.
      expect(job.errorLog).not.toMatch(/run OCR on it first/i);
    });

    it('and the error log never contains document TEXT', async () => {
      // `error_log` is operator-facing and the document is tenant
      // content — the same rule that applies to detection logs.
      const secret = 'CONFIDENTIAL-ACQUISITION-PROJECT-CODENAME';
      downloadObject.mockResolvedValue(
        await buildPdf([`  ${secret}  `], { repeat: 1 }),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await expect(processor.process(data)).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.errorLog ?? '').not.toContain(secret);
    });
  });

  /**
   * **Every page is either in the corpus or recorded as missing**.
   *
   * The invariant that closes BOTH silent drops. They fail identically from
   * outside — the document reports INDEXED and part of it is simply not
   * searchable — so the check compares page numbers in the chunk rows against
   * the page count the parser saw, which catches either.
   */
  describe('Pages that did not reach the corpus', () => {
    const flagsFor = (documentId: string) =>
      fx.prisma.documentFlag.findMany({ where: { documentId } });

    // A page that lands in the GAP between the two thresholds
    //
    // 61 characters, so it clears the parser's `MIN_PAGE_CHARACTERS` of 32 and
    // is never sent to OCR; 13 tokens, so it falls under the chunker's
    // `MIN_CHUNK_TOKENS` of 16 and is discarded there. That gap is precisely
    // where a page used to disappear having been counted a success, and a
    // fixture landing anywhere else would test a different drop.
    const THIN_PAGE =
      'Appendix C — Signature page, retained for the records office.';

    // Long enough to survive both, with `repeat: 1` so the thin page above is
    // not padded alongside it.
    const FULL_PAGE =
      'The annual leave policy grants twelve paid days each year and permits ' +
      'five of them to carry over into the following year, provided they are ' +
      'used before the thirty-first of March.';

    it('**a page dropped by the CHUNKER is flagged, not silently lost**', async () => {
      // The second drop point, and the one closing the parser alone would
      // have missed: this page has text, so the parser keeps it — and then it
      // falls under `MIN_CHUNK_TOKENS` and vanishes at chunking having been
      // counted a success.
      //
      // `repeat: 1` is what makes it thin; the fixture defaults to 40 for
      // exactly this reason.
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await processor.process(data);

      const flags = await flagsFor(data.documentId);

      expect(flags).toHaveLength(1);
      expect(flags[0].flagType).toBe(DocumentFlagType.PAGES_NOT_INDEXED);
      // **WARNING, not the INFO default** — a one-word omission is what would
      // bury this under the `UNRETRIEVED` noise in the worklist.
      expect(flags[0].severity).toBe(DocumentFlagSeverity.WARNING);
      expect(flags[0].detail).toMatch(/page/i);
    });

    it('**re-raises after a FIXED retry that still cannot read the pages**', async () => {
      // The end-to-end case the policy exists for. Someone sees the flag,
      // retries ingestion with different OCR languages, the parser still drops
      // the page — and the flag that says "your fix did not work" is precisely
      // the one the old rule silenced, because the earlier row was resolved.
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      const first = await queueDocument({ fileType: 'pdf' });
      await processor.process(first);

      const [raised] = await flagsFor(first.documentId);
      await documentFlags.resolve(
        raised.id,
        DocumentFlagResolution.FIXED,
        memberContext({
          id: tenant.userId,
          organizationId: tenant.organizationId,
        }),
      );

      // The retry: same document, a new job, and a parse that fails the same
      // way.
      const retry = await fx.prisma.ingestionJob.create({
        data: {
          organizationId: tenant.organizationId,
          documentId: first.documentId,
          bullmqJobId: '',
          status: IngestionJobStatus.QUEUED,
        },
      });
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      await processor.process({ ...first, ingestionJobId: retry.id });

      const flags = await flagsFor(first.documentId);
      expect(flags).toHaveLength(2);
      expect(flags.filter((flag) => flag.resolvedAt === null)).toHaveLength(1);
    });

    it('**a clean re-index CLOSES the flag, as a system resolution**', async () => {
      // Nothing else closes it. Resolution is otherwise a human act, so an
      // unresolved flag would mean "no human has looked" rather than "pages are
      // still missing" — a worklist item nobody can action, and a warning that
      // never clears for anything reader-facing derived from it.
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      const first = await queueDocument({ fileType: 'pdf' });
      await processor.process(first);

      const [raised] = await flagsFor(first.documentId);
      expect(raised.resolvedAt).toBeNull();

      // The fix: re-ingest with every page readable this time.
      const retry = await fx.prisma.ingestionJob.create({
        data: {
          organizationId: tenant.organizationId,
          documentId: first.documentId,
          bullmqJobId: '',
          status: IngestionJobStatus.QUEUED,
        },
      });
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, FULL_PAGE], { repeat: 1 }),
      );
      await processor.process({ ...first, ingestionJobId: retry.id });

      const [after] = await flagsFor(first.documentId);
      expect(after.resolvedAt).not.toBeNull();
      expect(after.resolution).toBe(DocumentFlagResolution.FIXED);
      // No actor: the pipeline closed it, not a person.
      expect(after.resolvedById).toBeNull();
    });

    it('**does NOT overwrite a human’s resolution**', async () => {
      // Conditional on `resolvedAt: null`. A Knowledge Manager who dismissed
      // this — "the appendix really is a photograph" — keeps their decision and
      // their reason.
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      const first = await queueDocument({ fileType: 'pdf' });
      await processor.process(first);

      const [raised] = await flagsFor(first.documentId);
      await documentFlags.resolve(
        raised.id,
        DocumentFlagResolution.DISMISSED,
        memberContext({
          id: tenant.userId,
          organizationId: tenant.organizationId,
        }),
        'the appendix is a photograph',
      );

      const retry = await fx.prisma.ingestionJob.create({
        data: {
          organizationId: tenant.organizationId,
          documentId: first.documentId,
          bullmqJobId: '',
          status: IngestionJobStatus.QUEUED,
        },
      });
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, FULL_PAGE], { repeat: 1 }),
      );
      await processor.process({ ...first, ingestionJobId: retry.id });

      const [after] = await flagsFor(first.documentId);
      expect(after.resolution).toBe(DocumentFlagResolution.DISMISSED);
      expect(after.resolutionComment).toBe('the appendix is a photograph');
      expect(after.resolvedById).toBe(tenant.userId);
    });

    it('and the document still INDEXES — 197 good pages beat discarding 200', async () => {
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });
      expect(document.status).toBe(DocumentStatus.INDEXED);
    });

    it('**the flag names page numbers and never document text**', async () => {
      // `DocumentFlag.detail` is `@db.Text` and operator-facing,
      // which puts it under the same rule as `error_log` — and it is the field
      // most likely to grow a helpful excerpt later.
      // 50 characters and 12 tokens — in the same gap as `THIN_PAGE`, so the
      // page is kept by the parser and dropped by the chunker. The original
      // wording measured 16 tokens exactly and survived, which is a reminder
      // that the boundary here is TOKENS and the eye counts characters.
      const secret = 'Signature page for codename BLUEHARVEST, retained.';
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, secret], { repeat: 1 }),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await processor.process(data);

      const [flag] = await flagsFor(data.documentId);

      expect(flag.detail).not.toContain('BLUEHARVEST');
      expect(flag.detail).toMatch(/1 of 2 page/);
    });

    it('**processing the same document twice raises ONE flag**', async () => {
      // Reachable today: BullMQ retries a failed job, and the flag is written
      // before the steps that can still fail — so a job that flags three
      // missing pages and then dies at the Qdrant upsert comes back and writes
      // the finding a second time. The worklist would show one document twice.
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await processor.process(data);
      await processor.process(data);

      expect(await flagsFor(data.documentId)).toHaveLength(1);
    });

    it('**and a DISMISSED flag is never re-raised**', async () => {
      // The rule `DocumentFlagWriter` spends a paragraph on: a human
      // dismissing a flag is a decision, and re-raising it is arguing with
      // them until they stop reading the worklist. A Knowledge Manager who
      // confirms the appendix really is a photograph must not be overruled by
      // the next re-ingestion.
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await processor.process(data);
      await fx.prisma.documentFlag.updateMany({
        where: { documentId: data.documentId },
        data: { resolvedAt: new Date() },
      });

      await processor.process(data);

      const flags = await flagsFor(data.documentId);
      expect(flags).toHaveLength(1);
      expect(flags[0].resolvedAt).not.toBeNull();
    });

    it('a fully indexed document raises NO flag', async () => {
      // The over-reporting direction. A worklist that flags every document is
      // a worklist nobody opens.
      downloadObject.mockResolvedValue(
        await buildPdf([
          'Page one of the handbook',
          'Page two of the handbook',
        ]),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await processor.process(data);

      expect(await flagsFor(data.documentId)).toEqual([]);
    });

    it('and a format with no pages is never checked', async () => {
      // A DOCX has no pages until something paginates it, so there is nothing
      // that could have gone missing and nothing to compare against.
      const data = await queueDocument({ fileType: 'md' });

      await processor.process(data);

      expect(await flagsFor(data.documentId)).toEqual([]);
    });
  });

  /**
   * **A missing OCR binary is a SERVER fault, and has to read like one.**
   *
   * Every one of these pages fails for a reason the uploader cannot act on, and
   * the generic no-text failure tells them to re-upload in another language —
   * advice that cannot work, and that points the only person looking away from
   * the actual fault.
   */
  describe('When OCR is unavailable on this deployment', () => {
    const flagsFor = (documentId: string) =>
      fx.prisma.documentFlag.findMany({ where: { documentId } });

    const jobFor = (ingestionJobId: string) =>
      fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: ingestionJobId },
      });

    /**
     * Under `MIN_PAGE_CHARACTERS` (32), so the parser sends it to OCR.
     *
     * A TEXT page rather than a rasterized one, and deliberately: what is under
     * test is the reason a page carries out of `ocrThinPages`, and `thin` is
     * decided on character count alone. Fifty rasterized pages would spend
     * minutes proving the same thing about the same code path.
     */
    const SHORT_PAGE = 'Figure 1.';

    /** Survives both floors, so the document has something to index. */
    const FULL_PAGE =
      'The annual leave policy grants twelve paid days each year and permits ' +
      'five of them to carry over into the following year, provided they are ' +
      'used before the thirty-first of March.';

    /**
     * 61 characters and 13 tokens — over the parser's floor, under the
     * chunker's.
     *
     * The third origin, and the one `failedPages` structurally cannot see: this
     * page is never thin, never reaches OCR, and vanishes at `MIN_CHUNK_TOKENS`
     * having been counted a success.
     */
    const THIN_PAGE =
      'Appendix C — Signature page, retained for the records office.';

    /** Forces the memoised probe to report this deployment cannot OCR. */
    const withoutOcr = () =>
      faults.replace(
        fx.moduleRef.get(OcrService),
        'checkAvailability',
        // eslint-disable-next-line @typescript-eslint/require-await
        async () => false,
      );

    it('1. **a fully scanned PDF is REFUSED, naming the DEPLOYMENT**', async () => {
      // Every page needed OCR, none got it, so there is nothing to index — and
      // the reason a Knowledge Manager finds in `error_log` has to be the one
      // that is true.
      withoutOcr();
      downloadObject.mockResolvedValue(
        await buildPdf([SHORT_PAGE, SHORT_PAGE], { repeat: 1 }),
      );

      const data = await queueDocument({ fileType: 'pdf' });
      const outcome = await processor.process(data);

      expect(outcome).toBe(INGESTION_OUTCOMES.REFUSED);

      const job = await jobFor(data.ingestionJobId);
      expect(job.status).toBe(IngestionJobStatus.FAILED);
      expect(job.errorLog).toMatch(/not available on this deployment/i);
      expect(job.errorLog).toMatch(/server configuration/i);
      expect(job.errorCode).toBe(IngestionErrorCode.OCR_UNAVAILABLE);
      expect(job.failedStage).toBe(IngestionStage.PARSING);
    });

    it('2. **…and that message never mentions LANGUAGE**', async () => {
      // The half that matters, and the half test 1 would pass without: the
      // generic no-text failure says "if it is not in English, re-upload it
      // specifying its language", which sends someone to re-upload a file that
      // will fail identically while the server stays broken.
      withoutOcr();
      downloadObject.mockResolvedValue(
        await buildPdf([SHORT_PAGE, SHORT_PAGE], { repeat: 1 }),
      );

      const data = await queueDocument({ fileType: 'pdf' });
      await processor.process(data);

      const job = await jobFor(data.ingestionJobId);
      expect(job.errorLog).not.toMatch(/language/i);
      expect(job.errorLog).not.toMatch(/English/i);
    });

    it('3. **but a HEALTHY deployment that cannot read the scan still names language**', async () => {
      // The other direction, and the reason this is a branch rather than a
      // rewording. OCR ran and got nothing usable — which really is most often
      // the wrong language, and really is something the uploader can fix.
      const ocr = fx.moduleRef.get(OcrService);
      faults.replace(ocr, 'recognizePage', () =>
        Promise.resolve({ ok: false, reason: 'no_text' } as never),
      );
      downloadObject.mockResolvedValue(
        await buildPdf([SHORT_PAGE, SHORT_PAGE], { repeat: 1 }),
      );

      const data = await queueDocument({ fileType: 'pdf' });
      const outcome = await processor.process(data);

      expect(outcome).toBe(INGESTION_OUTCOMES.REFUSED);

      const job = await jobFor(data.ingestionJobId);
      expect(job.errorLog).toMatch(/language/i);
      expect(job.errorLog).not.toMatch(/deployment/i);
    });

    it('4. **a PARTLY scanned PDF indexes, and the flag names the deployment**', async () => {
      // 197 good pages beat discarding 200, so this is a flag rather than a
      // failure — but the flag is the only place the server fault is said, and
      // saying "re-upload it in another language" here is the same wrong advice
      // with a smaller audience.
      withoutOcr();
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, SHORT_PAGE], { repeat: 1 }),
      );
      // The OPERATOR channel, and this case needs it more than the refusal
      // does: the document reports INDEXED, so the only other trace of the
      // server fault is a flag on a tenant's worklist no operator reads.
      const logged = faults.spy(
        (processor as unknown as { logger: Logger }).logger,
        'error',
      );

      const data = await queueDocument({ fileType: 'pdf' });
      const outcome = await processor.process(data);

      expect(outcome).toBe(INGESTION_OUTCOMES.INDEXED);

      const [flag] = await flagsFor(data.documentId);
      expect(flag.flagType).toBe(DocumentFlagType.PAGES_NOT_INDEXED);
      expect(flag.detail).toMatch(
        /2: OCR is not available on this deployment/i,
      );
      expect(logged).toHaveBeenCalledWith(
        expect.stringMatching(/OCR is unavailable on this deployment/i),
      );
    });

    it('5. **three causes at once are PARTITIONED, not labeled**', async () => {
      // The failure this exists to prevent: one `binary_missing` page
      // relabeling every other gap in the document as a server fault, so the
      // page that really is in the wrong language never gets that advice.
      //
      // Page 1 indexes. Page 2 clears the parser's floor and dies at the
      // chunker's — the origin `failedPages` cannot see. Pages 3-53 are 51 thin
      // pages: the first 50 reach OCR and get `binary_missing`, and page 53 is
      // past `MAX_OCR_PAGES` and never reaches it at all.
      withoutOcr();
      downloadObject.mockResolvedValue(
        await buildPdf(
          [
            FULL_PAGE,
            THIN_PAGE,
            ...Array.from({ length: 51 }, () => SHORT_PAGE),
          ],
          { repeat: 1 },
        ),
      );

      const data = await queueDocument({ fileType: 'pdf' });
      const outcome = await processor.process(data);

      expect(outcome).toBe(INGESTION_OUTCOMES.INDEXED);

      const [flag] = await flagsFor(data.documentId);
      // Each cause speaks for its OWN pages and no others. Page 2 is the whole
      // assertion: it is in `missing`, absent from `failedPages`, and belongs
      // to neither of the two causes the reason map can name.
      expect(flag.detail).toMatch(
        /\b3-52: OCR is not available on this deployment/i,
      );
      expect(flag.detail).toMatch(
        /\b53: this document exceeds the 50-page OCR limit/i,
      );
      expect(flag.detail).toMatch(/\b2: scanned pages are read with OCR/i);
    });

    it('6. **a page lost at the CHUNKER alone is never attributed to OCR**', async () => {
      // No page in this document ever reached OCR, so neither OCR sentence may
      // appear — and the missing set still has to be derived from the page
      // count, because `failedPages` is empty here and always will be.
      downloadObject.mockResolvedValue(
        await buildPdf([FULL_PAGE, THIN_PAGE], { repeat: 1 }),
      );

      const data = await queueDocument({ fileType: 'pdf' });
      await processor.process(data);

      const [flag] = await flagsFor(data.documentId);
      expect(flag.detail).toMatch(/2: scanned pages are read with OCR/i);
      expect(flag.detail).not.toMatch(/deployment/i);
      expect(flag.detail).not.toMatch(/OCR limit/i);
    });

    it('7. **a CAPPED document on a healthy deployment is not a server fault**', async () => {
      // `page_cap` exists because of this test. Borrowing `binary_missing` for
      // pages past the cap would cost nothing here except telling a tenant with
      // a perfectly working deployment to go and contact an administrator.
      const ocr = fx.moduleRef.get(OcrService);
      faults.replace(ocr, 'recognizePage', () =>
        Promise.resolve({ ok: false, reason: 'no_text' } as never),
      );
      downloadObject.mockResolvedValue(
        await buildPdf(
          [FULL_PAGE, ...Array.from({ length: 51 }, () => SHORT_PAGE)],
          { repeat: 1 },
        ),
      );

      const data = await queueDocument({ fileType: 'pdf' });
      await processor.process(data);

      const [flag] = await flagsFor(data.documentId);
      expect(flag.detail).toMatch(
        /\b52: this document exceeds the 50-page OCR limit/i,
      );
      expect(flag.detail).not.toMatch(/deployment/i);
      expect(flag.detail).not.toMatch(/administrator/i);
    });

    it('8. **the refusal costs ONE attempt, not three**', async () => {
      // Returned, not thrown. `attempts: 3` on a deterministic failure re-parses
      // and re-rasterizes every image page twice more to reach a conclusion
      // that cannot change — and installing tesseract is a deploy, which
      // replaces the process this probe is memoised in anyway.
      withoutOcr();
      downloadObject.mockResolvedValue(
        await buildPdf([SHORT_PAGE, SHORT_PAGE], { repeat: 1 }),
      );

      const data = await queueDocument({ fileType: 'pdf' });

      await expect(processor.process(data)).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );
    });
  });

  describe('a replace: the file follows the version that answers (known gap 72)', () => {
    let emitSuperseded: jest.SpyInstance;

    beforeEach(() => {
      emitSuperseded = jest
        .spyOn(fx.moduleRef.get(StorageReferenceService), 'emitSuperseded')
        .mockReturnValue(undefined);
    });

    /**
     * An INDEXED document with three live chunks and an open flag, and a
     * replace's new file pending: what `replaceDocument` leaves behind.
     */
    const replacing = async () => {
      const data = await queueDocument({ status: DocumentStatus.INDEXED });
      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });
      await createChunks(fx.prisma, document, 3);
      const flag = await createFlag(fx.prisma, document);
      const pending = `organizations/${tenant.organizationId}/documents/${document.id}/new.md`;
      await fx.prisma.document.update({
        where: { id: document.id },
        data: {
          pendingFileUrl: pending,
          pendingFileType: 'md',
          pendingFileSizeBytes: BigInt(2048),
          pendingFileHash: 'b'.repeat(64),
        },
      });

      return {
        data: { ...data, objectPath: pending },
        document,
        flag,
        pending,
      };
    };

    const documentOf = (id: string) =>
      fx.prisma.document.findUniqueOrThrow({ where: { id } });

    it('**at the swap, the pending file goes live, the old one is superseded, the old flags close**', async () => {
      const { data, document, flag, pending } = await replacing();

      await expect(processor.process(data)).resolves.toBe(
        INGESTION_OUTCOMES.INDEXED,
      );

      const after = await documentOf(document.id);
      expect(after.fileUrl).toBe(pending);
      expect(after.fileType).toBe('md');
      expect(after.fileSizeBytes).toBe(BigInt(2048));
      expect(after.fileHash).toBe('b'.repeat(64));
      expect(after.pendingFileUrl).toBeNull();
      expect(after.pendingFileType).toBeNull();
      expect(after.pendingFileSizeBytes).toBeNull();
      expect(after.pendingFileHash).toBeNull();
      expect(emitSuperseded).toHaveBeenCalledWith(
        document.fileUrl,
        SupersededReason.REPLACED,
      );
      const closed = await fx.prisma.documentFlag.findUniqueOrThrow({
        where: { id: flag.id },
      });
      expect(closed.resolution).toBe(DocumentFlagResolution.DOCUMENT_REPLACED);
      expect(closed.resolvedById).toBeNull();

      // The storage total is the new file alone, not old plus new.
      const usage = await fx.moduleRef
        .get(PlatformUsageService)
        .getPlatformUsage({ organizationIds: [tenant.organizationId] });
      expect(usage.usage[0].usedBytes).toBe(2048);
    });

    it('**a failed update keeps both files and the old version; Retry runs the new file, and its swap removes the old**', async () => {
      const { data, document, flag, pending } = await replacing();
      downloadObject.mockResolvedValueOnce(Buffer.from('tiny', 'utf8'));

      await expect(processor.process(data)).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );

      // The old version, whole: file, chunks and flags. The new file stays
      // pending, so the page's "Retry to process the new file again" can.
      const failed = await documentOf(document.id);
      expect(failed.fileUrl).toBe(document.fileUrl);
      expect(failed.pendingFileUrl).toBe(pending);
      expect(
        await fx.prisma.documentChunk.count({
          where: { documentId: document.id, isStaged: false },
        }),
      ).toBe(3);
      expect(
        (
          await fx.prisma.documentFlag.findUniqueOrThrow({
            where: { id: flag.id },
          })
        ).resolvedAt,
      ).toBeNull();
      expect(emitSuperseded).not.toHaveBeenCalled();

      const queue = fx.moduleRef.get(IngestionQueueService);
      jest.spyOn(queue, 'discard').mockResolvedValue(undefined);
      const enqueue = jest.spyOn(queue, 'enqueue').mockResolvedValue(undefined);
      await fx.moduleRef
        .get(IngestionJobsService)
        .retryIngestionJob(
          { id: data.ingestionJobId },
          memberContext(
            { id: tenant.userId, organizationId: tenant.organizationId },
            ['document.read', 'document.reindex'],
            { departmentIds: [tenant.departmentId] },
          ),
        );

      const retried = enqueue.mock.calls[0][0];
      expect(retried.objectPath).toBe(pending);
      expect(retried.fileType).toBe('md');

      await expect(processor.process(retried)).resolves.toBe(
        INGESTION_OUTCOMES.INDEXED,
      );
      expect((await documentOf(document.id)).fileUrl).toBe(pending);
      expect(emitSuperseded).toHaveBeenCalledWith(
        document.fileUrl,
        SupersededReason.REPLACED,
      );
    });

    it('a reindex of the live file moves nothing, even with a replace pending', async () => {
      const { data, document, pending } = await replacing();

      await expect(
        processor.process({ ...data, objectPath: document.fileUrl }),
      ).resolves.toBe(INGESTION_OUTCOMES.INDEXED);

      const after = await documentOf(document.id);
      expect(after.fileUrl).toBe(document.fileUrl);
      expect(after.pendingFileUrl).toBe(pending);
      expect(emitSuperseded).not.toHaveBeenCalled();
    });
  });

  describe('PDF page attribution', () => {
    it('6b. Attributes each chunk to the PAGE it came from', async () => {
      // test 2 — the citation payload. "Page 4, §2.1" is a fact about the
      // document, and the only place it can be recovered is during parsing:
      // the default PDF extraction concatenates everything into one string,
      // and reconstructing page boundaries afterwards means guessing at form
      // feeds. That is how "page 4" becomes approximately page 4.
      downloadObject.mockResolvedValue(
        await buildPdf([
          'Expense policy for domestic travel claims.',
          'Expense policy for international travel claims.',
          'Leave policy for statutory holiday entitlement.',
        ]),
      );
      const data = await queueDocument({ fileType: 'pdf' });

      await processor.process(data);

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
        orderBy: { chunkIndex: 'asc' },
      });

      expect(chunks.length).toBeGreaterThanOrEqual(3);
      // Ascending and 1-based. A zero-based page number is a citation that is
      // wrong by one for the whole corpus — plausible enough that nobody
      // reports it and everybody stops trusting the links.
      expect(chunks[0].pageNumber).toBe(1);
      expect(new Set(chunks.map((chunk) => chunk.pageNumber))).toEqual(
        new Set([1, 2, 3]),
      );

      const international = chunks.find((chunk) =>
        chunk.contentText.includes('international'),
      );
      expect(international?.pageNumber).toBe(2);
    });
  });

  describe('observability', () => {
    it('6c. Is LOCATABLE mid-flight, not silently PARSING for ten minutes', async () => {
      // and the assertion is deliberately made WHILE the job runs.
      //
      // The purpose of RDM Table 20 is that a stuck 200-page PDF can be found:
      // someone looking at the document sees which phase it is in. Asserting
      // the transitions after the fact would pass for an implementation that
      // wrote every status at the very end — which tells an operator staring
      // at a hung job exactly nothing.
      let releaseDownload: (bytes: Buffer) => void = () => undefined;
      downloadObject.mockReturnValue(
        new Promise<Buffer>((resolve) => {
          releaseDownload = resolve;
        }),
      );

      const data = await queueDocument();
      const running = processor.process(data);

      // PARSING, observable from another connection while the download hangs.
      //
      // **An explicit budget, because the default one assumed an idle box** —
      // known gap #13's first sighting. This polls its own job row in
      // Postgres, touches no queue and opens no Redis connection, so its
      // failure was never cross-suite interference: it was a 5-second budget
      // expiring when `--runInBand` gave the machine more to do. Measured
      // during the CI phase: the same suites run ~2.4x slower under CPU
      // contention, which puts a fast pass uncomfortably close to that
      // ceiling. 20s stays well inside the file's 30s test timeout, so a real
      // hang still fails as a hang rather than as a jest timeout.
      await waitFor(async () => {
        const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
          where: { id: data.ingestionJobId },
        });
        return job.status === String(IngestionJobStatus.PARSING);
      }, 20_000);

      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });
      // And the DOCUMENT says PROCESSING, so the knowledge-base list shows a
      // document being worked on rather than one stuck at PENDING.
      expect(document.status).toBe(DocumentStatus.PROCESSING);

      releaseDownload(markdownFixture(4));
      await expect(running).resolves.toBe('INDEXED');

      const finished = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(finished.status).toBe(IngestionJobStatus.COMPLETED);
    });

    it('6d. Reaches EMBEDDING as a distinct phase, not straight from PARSING', async () => {
      // CHUNKING and EMBEDDING being distinct is what makes a stuck job
      // ATTRIBUTABLE: "it has been embedding for ten minutes" and "it has been
      // parsing for ten minutes" point at different subsystems.
      let releaseEmbedding: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        releaseEmbedding = resolve;
      });

      // Restores itself so the SECOND call runs for real — and is registered
      // with the injector too, so a failure before the gate opens does not
      // leave the whole embedding client mocked for the rest of the file.
      const embedBatch = faults.replace(
        fx.embeddings,
        'embedBatch',
        async (texts: readonly EmbeddingInput[], model: string) => {
          await gate;
          embedBatch.mockRestore();
          return fx.embeddings.embedBatch(texts, model);
        },
      );

      const data = await queueDocument();
      const running = processor.process(data);

      await waitFor(async () => {
        const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
          where: { id: data.ingestionJobId },
        });
        return job.status === String(IngestionJobStatus.EMBEDDING);
      });

      releaseEmbedding();
      await expect(running).resolves.toBe('INDEXED');
    });
  });

  describe('metering', () => {
    it('7. Writes one EMBEDDING ledger row per batch, not per chunk', async () => {
      // Per chunk, `ai_generations` would be dominated by ingestion noise and
      // the retention rollups that exist to control its size would be fighting
      // a problem batching removes for free.
      const data = await queueDocument();

      await processor.process(data);
      await waitFor(
        async () =>
          (await fx.prisma.aiGeneration.count()) === fx.embeddings.calls.length,
      );

      const rows = await fx.prisma.aiGeneration.findMany();
      expect(rows).toHaveLength(fx.embeddings.calls.length);
      for (const row of rows) {
        expect(row.purpose).toBe(AiGenerationPurpose.EMBEDDING);
        expect(row.modelName).toBe(EMBEDDING_MODEL);
        expect(row.promptTokens).toBeGreaterThan(0);
        // An embedding has no completion side at all, so a non-zero value here
        // would mean the cost was computed against a rate that cannot apply.
        expect(row.completionTokens).toBe(0);
        expect(row.estimatedCostMicros).toBeGreaterThan(0n);
        // System work: nobody is waiting on this, and attributing the spend to
        // whoever uploaded the file hours ago would be a guess.
        expect(row.userId).toBeNull();
      }
    });

    it('**7b. charges what the chunker counted**: the ledger’s tokens are the chunks’ stored token_count', async () => {
      const data = await queueDocument();

      await processor.process(data);
      await waitFor(
        async () =>
          (await fx.prisma.aiGeneration.count()) === fx.embeddings.calls.length,
      );

      const charged = await fx.prisma.aiGeneration.aggregate({
        _sum: { promptTokens: true },
      });
      const counted = await fx.prisma.documentChunk.aggregate({
        where: { documentId: data.documentId },
        _sum: { tokenCount: true },
      });
      expect(counted._sum.tokenCount).toBeGreaterThan(0);
      expect(charged._sum.promptTokens).toBe(counted._sum.tokenCount);
    });

    it('8. CHARGES the counter before recording, and the counter is non-zero', async () => {
      const data = await queueDocument();

      await processor.process(data);

      const keys = await redis.keys('quota:*');
      expect(keys).toHaveLength(1);
      expect(Number(await redis.get(keys[0]))).toBeGreaterThan(0);
    });

    it('9. Batches at EMBEDDING_BATCH_SIZE rather than sending everything at once', async () => {
      downloadObject.mockResolvedValue(markdownFixture(40));
      const data = await queueDocument();

      await processor.process(data);

      expect(fx.embeddings.calls.length).toBeGreaterThan(1);
      for (const call of fx.embeddings.calls) {
        expect(call.texts.length).toBeLessThanOrEqual(EMBEDDING_BATCH_SIZE);
      }
    });
  });

  describe('the billing key (known gap 79)', () => {
    const counterNow = async () =>
      BigInt(
        (await redis.get(
          quotaCounterKey(tenant.organizationId, CYCLE_START),
        )) ?? '0',
      );
    const billedSum = async () =>
      (
        await fx.prisma.aiGeneration.aggregate({
          where: { billed: true },
          _sum: { estimatedCostMicros: true },
        })
      )._sum.estimatedCostMicros ?? 0n;

    it('29. **a batch cut after its charge is retried without a second charge; every provider call stays on the ledger**', async () => {
      downloadObject.mockResolvedValue(markdownFixture(40));
      // The cut: the second batch is charged and recorded, then its upsert
      // fails, and BullMQ's next attempt embeds it again.
      const upsert = qdrant.upsertChunks.bind(qdrant);
      let upserts = 0;
      faults.replace(qdrant, 'upsertChunks', (points: ChunkPoint[]) => {
        upserts += 1;
        if (upserts === 2) return Promise.reject(new Error('qdrant blinked'));
        return upsert(points);
      });
      const data = await queueDocument();

      await expect(processor.process(data, false)).rejects.toThrow(
        'qdrant blinked',
      );
      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const calls = fx.embeddings.calls.length;
      const batches = calls - 1;
      expect(batches).toBeGreaterThan(1);
      await waitFor(
        async () => (await fx.prisma.aiGeneration.count()) === calls,
      );
      expect(
        await fx.prisma.aiGeneration.count({ where: { billed: true } }),
      ).toBe(batches);
      expect(
        await fx.prisma.aiGeneration.count({ where: { billed: false } }),
      ).toBe(1);

      const billed = await billedSum();
      expect(await counterNow()).toBe(billed);
      await fx.moduleRef
        .get(QuotaReconciliationJob)
        .reconcile(tenant.organizationId, CYCLE_START);
      expect(await counterNow()).toBe(billed);
    });

    it('31. **a spend write that fails fails the batch, and the retry writes the row once, billed**', async () => {
      downloadObject.mockResolvedValue(markdownFixture(40));
      // The first batch's ledger write fails once: its attempt must fail
      // rather than go on with the spend unrecorded.
      faults.failScoped(
        fx.prisma,
        'aiGeneration',
        'create',
        new Error('ledger blinked'),
        { once: true },
      );
      const data = await queueDocument();

      await expect(processor.process(data, false)).rejects.toThrow(
        'ledger blinked',
      );
      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const calls = fx.embeddings.calls.length;
      const batches = calls - 1;
      expect(batches).toBeGreaterThan(1);
      // Every call is on the ledger, and each batch is billed once: the
      // re-embedded batch's row is the billed one, its lost first write never
      // having landed.
      expect(await fx.prisma.aiGeneration.count()).toBe(batches);
      expect(
        await fx.prisma.aiGeneration.count({ where: { billed: true } }),
      ).toBe(batches);
      expect(await counterNow()).toBe(await billedSum());
    });

    it('30. **A real second version is charged again**', async () => {
      const data = await queueDocument();
      await expect(processor.process(data)).resolves.toBe('INDEXED');
      const first = await counterNow();

      // A reindex of the same file: a new job, so new keys.
      await expect(processor.process(await requeue(data))).resolves.toBe(
        'INDEXED',
      );

      await waitFor(
        async () =>
          (await fx.prisma.aiGeneration.count()) === fx.embeddings.calls.length,
      );
      expect(await counterNow()).toBe(first * 2n);
      expect(
        await fx.prisma.aiGeneration.count({ where: { billed: false } }),
      ).toBe(0);
    });
  });

  describe('the budget cap', () => {
    it('10. Leaves the job QUEUED rather than FAILED when the tenant is at the cap', async () => {
      // RDM §1.14. A tenant who overspent on chat must not also lose document
      // onboarding, and FAILED discards parsing work already done.
      getAiEntitlement.mockResolvedValue({
        budgetMicros: 0n,
        billingCycleStart: CYCLE_START,
      });
      const data = await queueDocument();

      await expect(processor.process(data)).resolves.toBe('DEFERRED');

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });

      expect(job.status).toBe(IngestionJobStatus.QUEUED);
      expect(job.errorLog).toBeNull();
      // Why it waits, so the page can say so.
      expect(job.waitingReason).toBe(IngestionWaitingReason.AI_ALLOWANCE);
      expect(document.status).toBe(DocumentStatus.PENDING);
      expect(fx.embeddings.calls).toHaveLength(0);
    });

    it('11. KEEPS the parsing work, so a cycle roll resumes at the embedding step', async () => {
      // The reason the deferral is not a failure: the staged chunks survive,
      // and the resumed run embeds only the ones without a vector
      // ('replacing a document', the deferral row).
      getAiEntitlement.mockResolvedValue({
        budgetMicros: 0n,
        billingCycleStart: CYCLE_START,
      });
      const data = await queueDocument();

      await processor.process(data);

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
      });
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.every((chunk) => chunk.vectorPointId === null)).toBe(true);
    });

    it('12. Drains on the next run once the cycle rolls', async () => {
      getAiEntitlement.mockResolvedValue({
        budgetMicros: 0n,
        billingCycleStart: CYCLE_START,
      });
      const data = await queueDocument();
      await processor.process(data);

      // A new cycle is a new Redis key — no explicit cache bust, which is the
      // whole point of putting the cycle in the key.
      getAiEntitlement.mockResolvedValue({
        budgetMicros: BUDGET_MICROS,
        billingCycleStart: new Date('2026-09-01T00:00:00.000Z'),
      });

      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
      });
      expect(chunks.every((chunk) => chunk.vectorPointId !== null)).toBe(true);
      // Started again, so it no longer waits for anything.
      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.waitingReason).toBeNull();
    });
  });

  describe('failure and recovery', () => {
    it('13. Records the failure on the JOB ROW, where a human will find it', async () => {
      fx.embeddings.failNext = new Error('embedding provider is down');
      const data = await queueDocument();

      await expect(processor.process(data)).rejects.toThrow(
        'embedding provider is down',
      );

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });

      expect(job.status).toBe(IngestionJobStatus.FAILED);
      expect(job.errorLog).toContain('embedding provider is down');
      expect(job.errorCode).toBe(IngestionErrorCode.PROVIDER_FAILURE);
      expect(job.failedStage).toBe(IngestionStage.EMBEDDING);
      expect(document.status).toBe(DocumentStatus.FAILED);
    });

    it('13c. Any other failure is OTHER, at the stage it was in; a later success clears both', async () => {
      downloadObject.mockRejectedValueOnce(new Error('storage is unreachable'));
      const data = await queueDocument();

      await expect(processor.process(data)).rejects.toThrow(
        'storage is unreachable',
      );
      let job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.errorCode).toBe(IngestionErrorCode.OTHER);
      expect(job.failedStage).toBe(IngestionStage.PARSING);

      // BullMQ's next attempt runs the same row.
      await expect(processor.process(data)).resolves.toBe('INDEXED');
      job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.errorCode).toBeNull();
      expect(job.failedStage).toBeNull();
    });

    it('**13a. A document over the chunk ceiling is REFUSED, not retried**', async () => {
      // The bound that was missing at every document size. `MAX_OCR_PAGES_PER_DOCUMENT`
      // caps the path that looks expensive; a text-dense document generates the
      // embedding calls and had no ceiling at all.
      //
      // The CHUNKER is faked, not the constant. A document big enough to
      // breach 20,000 chunks honestly would be ~9M tokens and the slowest test
      // in the repo; mocking the constant would test a number production never
      // uses. Returning an oversized array exercises the real guard against the
      // real ceiling.
      // eslint-disable-next-line @typescript-eslint/require-await
      faults.replace(chunker, 'chunk', async () => oversizedChunks() as never);

      const data = await queueDocument();
      const outcome = await processor.process(data);

      // **Returned, not thrown** — this is the assertion the typed error exists
      // for. A throw here is `attempts: 3`, which spends the embedding budget
      // twice more on a document that cannot succeed on any attempt.
      expect(outcome).toBe(INGESTION_OUTCOMES.REFUSED);

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.status).toBe(IngestionJobStatus.FAILED);
      // The reason names the ceiling, so a Knowledge Manager reading the row
      // knows to split the document rather than to re-upload it.
      expect(job.errorLog).toContain('ceiling');
      expect(job.errorCode).toBe(IngestionErrorCode.TOO_LONG);
      expect(job.failedStage).toBe(IngestionStage.CHUNKING);
    });

    it('**13b. …and it costs no embedding call at all**', async () => {
      // The refusal has to happen BEFORE the spend, or the ceiling is a report
      // rather than a bound. 13a would pass either way — the job is FAILED and
      // the outcome REFUSED whether the check runs before or after embedding.
      // eslint-disable-next-line @typescript-eslint/require-await
      faults.replace(chunker, 'chunk', async () => oversizedChunks() as never);

      const before = fx.embeddings.calls.length;
      await processor.process(await queueDocument());

      expect(fx.embeddings.calls.length).toBe(before);
    });

    it('14. Leaves chunks WITHOUT a vector_point_id when embedding fails', async () => {
      // The write-back ordering, from the failure side: Postgres must never
      // claim vectors that were not stored, because nothing downstream can
      // tell the difference.
      // Not the last attempt: that one purges the staged chunks.
      fx.embeddings.failNext = new Error('embedding provider is down');
      const data = await queueDocument();

      await processor.process(data, false).catch(() => undefined);

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
      });
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.every((chunk) => chunk.vectorPointId === null)).toBe(true);
    });

    it('15. COMPLETES the leftovers on a re-run', async () => {
      // Recovery, and the reason the column is nullable: a chunk with no
      // `vector_point_id` is one whose upsert never happened, so Postgres
      // never claims a vector that is not there, and the retry embeds it.
      fx.embeddings.failNext = new Error('transient');
      const data = await queueDocument();
      await processor.process(data, false).catch(() => undefined);

      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const chunks = await fx.prisma.documentChunk.findMany({
        where: { documentId: data.documentId },
      });
      expect(chunks.every((chunk) => chunk.vectorPointId !== null)).toBe(true);
      await expect(
        qdrant.countPoints(data.documentId, tenant.organizationId),
      ).resolves.toBe(chunks.length);
    });

    it('16. REFUSES a redelivery of a completed job, rather than re-running it', async () => {
      // NATS core redelivers routinely. The guard is the terminal-status check
      // in `setJobStatus`, and it fires before the download — so the protection
      // against a doubled document is "the job is spent", not anything in the
      // chunk or point writes.
      //
      // Asserting the outcome matters: without it this reads as "two clean runs
      // are idempotent" while the second run never starts, which makes every
      // store assertion after it true for the wrong reason.
      const data = await queueDocument();

      await processor.process(data);
      const first = await fx.prisma.documentChunk.count({
        where: { documentId: data.documentId },
      });

      await expect(processor.process(data)).resolves.toBe('CANCELLED');

      const second = await fx.prisma.documentChunk.count({
        where: { documentId: data.documentId },
      });
      expect(second).toBe(first);
      expect(fx.embeddings.calls).toHaveLength(1);
    });

    it('16b. Leaves ONE set of points when a second job re-runs the document', async () => {
      // The real "runs twice" path: a new job row, which is what retry and
      // reindex create. Chunk rows are deleted and recreated, their point ids
      // go with them, and without the purge the first run's points stay in the
      // collection addressable by nothing.
      const data = await queueDocument();
      await processor.process(data);

      const first = await qdrant.countPoints(
        data.documentId,
        tenant.organizationId,
      );
      expect(first).toBeGreaterThan(0);

      await expect(processor.process(await requeue(data))).resolves.toBe(
        'INDEXED',
      );

      const chunks = await fx.prisma.documentChunk.count({
        where: { documentId: data.documentId },
      });
      expect(chunks).toBe(first);
      await expect(
        qdrant.countPoints(data.documentId, tenant.organizationId),
      ).resolves.toBe(chunks);
    });

    it('18. Leaves no points from the batches a PARTIAL failure had already upserted', async () => {
      // The shape the defect actually occurs in, and the one a single-batch
      // document cannot produce: batch 1 reaches Qdrant, batch 2 throws. The
      // retry keeps batch 1's rows and points and adds the rest, so every
      // point belongs to a row.
      const sections = 40;
      downloadObject.mockResolvedValue(markdownFixture(sections));

      const real = fx.embeddings.embedBatch.bind(fx.embeddings);
      let call = 0;
      faults.replace(
        fx.embeddings,
        'embedBatch',
        async (texts: readonly EmbeddingInput[], model: string) => {
          call += 1;
          if (call === 2) throw new Error('embedding provider is down');
          return real(texts, model);
        },
      );

      const data = await queueDocument();
      await processor.process(data, false).catch(() => undefined);

      // The arrangement is only worth anything if the first batch really did
      // reach Qdrant — a document that fits in one batch would make the rest
      // of this test vacuous.
      expect(call).toBeGreaterThan(1);
      const stranded = await qdrant.countPoints(
        data.documentId,
        tenant.organizationId,
      );
      expect(stranded).toBe(EMBEDDING_BATCH_SIZE);

      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const chunks = await fx.prisma.documentChunk.count({
        where: { documentId: data.documentId },
      });
      await expect(
        qdrant.countPoints(data.documentId, tenant.organizationId),
      ).resolves.toBe(chunks);
    });

    it('19. **A retry pays only for the batches the failed attempt did not embed**', async () => {
      // Known gap 11's own example: a provider failure on batch 2 of a long
      // document. The failed attempt's staged batch 1 still matches the file,
      // so BullMQ's retry embeds from batch 2 on.
      downloadObject.mockResolvedValue(markdownFixture(40));
      const real = fx.embeddings.embedBatch.bind(fx.embeddings);
      let call = 0;
      faults.replace(
        fx.embeddings,
        'embedBatch',
        async (texts: readonly EmbeddingInput[], model: string) => {
          call += 1;
          if (call === 2) throw new Error('embedding provider is down');
          return real(texts, model);
        },
      );
      const data = await queueDocument();
      await processor.process(data, false).catch(() => undefined);
      const total = await fx.prisma.documentChunk.count({
        where: { documentId: data.documentId },
      });
      expect(total).toBeGreaterThan(EMBEDDING_BATCH_SIZE);

      fx.embeddings.reset();
      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const retried = fx.embeddings.calls.flatMap((batch) => batch.texts);
      expect(retried).toHaveLength(total - EMBEDDING_BATCH_SIZE);
    });

    it('19b. A re-run of an indexed document embeds it whole: the live version is never reused', async () => {
      const data = await queueDocument();

      await processor.process(data);
      const firstRun = fx.embeddings.calls.flatMap(
        (batch) => batch.texts,
      ).length;

      fx.embeddings.reset();
      await expect(processor.process(await requeue(data))).resolves.toBe(
        'INDEXED',
      );
      const secondRun = fx.embeddings.calls.flatMap(
        (batch) => batch.texts,
      ).length;

      expect(firstRun).toBeGreaterThan(0);
      expect(secondRun).toBe(firstRun);
    });

    it('17. FAILS a file type it has no parser for', async () => {
      // **`bin`, and NOT a format name.** This used to say `xlsx`, which was a
      // fixture with an expiry date: `.xlsx` then got a parser and the test
      // started asserting that a working parser fails.
      //
      // `UNKNOWN_EXTENSION` cannot expire the same way. It is what confirm
      // writes for an accepted MIME type with no entry in `EXTENSION_BY_MIME`
      // — a real stored value, and one that by definition names no format, so
      // no parser can ever claim it.
      const data = await queueDocument({ fileType: UNKNOWN_EXTENSION });

      await expect(processor.process(data)).rejects.toThrow(
        /No parser for file type/,
      );

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.status).toBe(IngestionJobStatus.FAILED);
    });
  });

  describe('an attempt that will be tried again', () => {
    /** Spies before the run; the returned reader counts failure events. */
    const watchFailures = () => {
      const publish = faults.spy(
        fx.moduleRef.get(DocumentEventPublisher),
        'publish',
      );
      return () =>
        publish.mock.calls.filter(
          ([event]) =>
            (event as { pattern: string }).pattern ===
            DOCUMENT_PATTERNS.ingestionFailed,
        ).length;
    };

    it('20. **waits as RETRYING: the error on the job, the document PROCESSING, nothing published**', async () => {
      const failures = watchFailures();
      fx.embeddings.failNext = new Error('embedding provider is down');
      const data = await queueDocument();

      await expect(processor.process(data, false)).rejects.toThrow(
        'embedding provider is down',
      );

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      const document = await fx.prisma.document.findUniqueOrThrow({
        where: { id: data.documentId },
      });
      expect(job.status).toBe(IngestionJobStatus.QUEUED);
      expect(job.waitingReason).toBe(IngestionWaitingReason.RETRYING);
      expect(job.errorLog).toContain('embedding provider is down');
      expect(job.errorCode).toBe(IngestionErrorCode.PROVIDER_FAILURE);
      expect(job.failedStage).toBe(IngestionStage.EMBEDDING);
      expect(job.processedAt).toBeNull();
      expect(document.status).toBe(DocumentStatus.PROCESSING);
      expect(failures()).toBe(0);
    });

    it('21. The next attempt clears the error as it starts, then completes', async () => {
      fx.embeddings.failNext = new Error('transient');
      const data = await queueDocument();
      await processor.process(data, false).catch(() => undefined);

      // Read as the next attempt chunks: after its first move, before the end.
      let midRun: { waitingReason: string | null; errorLog: string | null } = {
        waitingReason: 'unread',
        errorLog: 'unread',
      };
      const realChunk = chunker.chunk.bind(chunker);
      faults.replace(chunker, 'chunk', async (...args: unknown[]) => {
        midRun = await fx.prisma.ingestionJob.findUniqueOrThrow({
          where: { id: data.ingestionJobId },
        });
        return (realChunk as (...a: unknown[]) => unknown)(...args) as never;
      });

      await expect(processor.process(data)).resolves.toBe('INDEXED');
      expect(midRun).toMatchObject({ waitingReason: null, errorLog: null });
      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job).toMatchObject({
        status: IngestionJobStatus.COMPLETED,
        errorLog: null,
        errorCode: null,
        failedStage: null,
      });
    });

    it('22. **Only the last attempt fails, and publishes once**', async () => {
      const failures = watchFailures();
      const data = await queueDocument();

      fx.embeddings.failNext = new Error('down');
      await processor.process(data, false).catch(() => undefined);
      fx.embeddings.failNext = new Error('still down');
      await processor.process(data, true).catch(() => undefined);

      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.status).toBe(IngestionJobStatus.FAILED);
      expect(job.waitingReason).toBeNull();
      expect(job.errorLog).toContain('still down');
      expect(failures()).toBe(1);
    });

    it("23. **A 429 waits the provider's delay and sends the same batch again, uncharged**", async () => {
      const charge = faults.spy(fx.moduleRef.get(AiLedgerService), 'charge');
      fx.embeddings.failNext = new RateLimited(1500);
      const data = await queueDocument();

      const startedAt = Date.now();
      await expect(processor.process(data)).resolves.toBe('INDEXED');
      const elapsed = Date.now() - startedAt;

      // The asked-for wait, not the 10 s default and not none.
      expect(elapsed).toBeGreaterThanOrEqual(1500);
      expect(elapsed).toBeLessThan(6000);
      const [refused, sentAgain] = fx.embeddings.calls;
      expect(sentAgain.texts).toEqual(refused.texts);
      // One charge per batch that came back; the refused call costs nothing.
      expect(charge).toHaveBeenCalledTimes(fx.embeddings.calls.length - 1);
    });

    it('24. Up to EMBEDDING_RATE_LIMIT_WAITS waits in a row, the batch still goes through', async () => {
      fx.embeddings.failNext = new RateLimited(1);
      fx.embeddings.failTimes = EMBEDDING_RATE_LIMIT_WAITS;
      const data = await queueDocument();

      await expect(processor.process(data)).resolves.toBe('INDEXED');
    });

    it('25. **One wait past the bound gives up the attempt, which then waits as RETRYING**', async () => {
      const failures = watchFailures();
      fx.embeddings.failNext = new RateLimited(1);
      fx.embeddings.failTimes = EMBEDDING_RATE_LIMIT_WAITS + 1;
      const data = await queueDocument();

      await expect(processor.process(data, false)).rejects.toThrow(
        'rate limited',
      );

      expect(fx.embeddings.calls).toHaveLength(EMBEDDING_RATE_LIMIT_WAITS + 1);
      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      expect(job.waitingReason).toBe(IngestionWaitingReason.RETRYING);
      expect(job.errorCode).toBe(IngestionErrorCode.PROVIDER_FAILURE);
      expect(failures()).toBe(0);
    });

    it('26. **A retry after a 429 pays only for the batches it did not embed**', async () => {
      downloadObject.mockResolvedValue(markdownFixture(40));
      const real = fx.embeddings.embedBatch.bind(fx.embeddings);
      let call = 0;
      faults.replace(
        fx.embeddings,
        'embedBatch',
        async (texts: readonly EmbeddingInput[], model: string) => {
          call += 1;
          // Batch 1 goes through; batch 2 is refused past the bound; the
          // retry's calls go through.
          if (call >= 2 && call <= EMBEDDING_RATE_LIMIT_WAITS + 2) {
            throw new RateLimited(1);
          }
          return real(texts, model);
        },
      );
      const data = await queueDocument();
      await processor.process(data, false).catch(() => undefined);
      expect(call).toBe(EMBEDDING_RATE_LIMIT_WAITS + 2);
      const total = await fx.prisma.documentChunk.count({
        where: { documentId: data.documentId },
      });
      expect(total).toBeGreaterThan(EMBEDDING_BATCH_SIZE);

      fx.embeddings.reset();
      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const retried = fx.embeddings.calls.flatMap((batch) => batch.texts);
      expect(retried).toHaveLength(total - EMBEDDING_BATCH_SIZE);
    });
  });

  describe('a closing worker (known gap 79)', () => {
    it('27. **stops between batches: the written batch stays, and the next run calls the provider only for the rest**', async () => {
      downloadObject.mockResolvedValue(markdownFixture(40));
      const charge = faults.spy(fx.moduleRef.get(AiLedgerService), 'charge');
      const closing = new AbortController();
      const real = fx.embeddings.embedBatch.bind(fx.embeddings);
      // The shutdown begins while the first batch is in flight.
      faults.replace(
        fx.embeddings,
        'embedBatch',
        async (texts: readonly EmbeddingInput[], model: string) => {
          closing.abort();
          return real(texts, model);
        },
      );
      const data = await queueDocument();

      await expect(
        processor.process(data, false, closing.signal),
      ).resolves.toBe(INGESTION_OUTCOMES.INTERRUPTED);

      const total = await fx.prisma.documentChunk.count({
        where: { documentId: data.documentId },
      });
      expect(total).toBeGreaterThan(EMBEDDING_BATCH_SIZE);
      expect(
        await fx.prisma.documentChunk.count({
          where: { documentId: data.documentId, vectorPointId: { not: null } },
        }),
      ).toBe(EMBEDDING_BATCH_SIZE);
      expect(fx.embeddings.calls).toHaveLength(1);
      expect(charge).toHaveBeenCalledTimes(1);
      const job = await fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });
      // Plain QUEUED: a shutdown isn't a problem with the file, and the web
      // reads RETRYING and an error code as one.
      expect(job).toMatchObject({
        status: IngestionJobStatus.QUEUED,
        waitingReason: null,
        errorLog: null,
        errorCode: null,
        failedStage: null,
      });

      // The replacement stays; with no signal on this run, its abort is moot.
      fx.embeddings.reset();
      await expect(processor.process(data)).resolves.toBe('INDEXED');

      const resumed = fx.embeddings.calls.flatMap((batch) => batch.texts);
      expect(resumed).toHaveLength(total - EMBEDDING_BATCH_SIZE);
    });

    it('28. **cuts a rate-limit wait short, with nothing charged**', async () => {
      const charge = faults.spy(fx.moduleRef.get(AiLedgerService), 'charge');
      const closing = new AbortController();
      fx.embeddings.failNext = new RateLimited(60_000);
      const data = await queueDocument();

      const startedAt = Date.now();
      const run = processor.process(data, false, closing.signal);
      await waitFor(() => fx.embeddings.calls.length === 1);
      closing.abort();

      await expect(run).resolves.toBe(INGESTION_OUTCOMES.INTERRUPTED);
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(charge).not.toHaveBeenCalled();
    });
  });

  describe('replacing a document', () => {
    /** `markdownFixture` with every chunk's text changed by `word`. */
    const variant = (sections: number, word: string): Buffer =>
      Buffer.from(
        markdownFixture(sections)
          .toString('utf8')
          .replaceAll('Employee', word)
          .replaceAll('Section', word)
          .replaceAll('policy', word)
          .replaceAll('Detailed', word),
        'utf8',
      );

    const rowsOf = async (documentId: string) => {
      const rows = await fx.prisma.documentChunk.findMany({
        where: { documentId },
        orderBy: { chunkIndex: 'asc' },
      });
      return {
        live: rows.filter((row) => !row.isStaged),
        staged: rows.filter((row) => row.isStaged),
      };
    };

    /**
     * Exactly one version: every live row has its point, live, the document
     * has no other point, and nothing is staged.
     *
     * @returns the live version's texts, in order.
     */
    const expectOneVersion = async (
      data: Awaited<ReturnType<typeof queueDocument>>,
    ) => {
      const { live, staged } = await rowsOf(data.documentId);
      expect(staged).toEqual([]);
      expect(live.length).toBeGreaterThan(0);

      const points = await qdrant.retrieve(
        live.map((row) => row.vectorPointId as string),
      );
      expect(points).toHaveLength(live.length);
      expect(
        points.every(
          (point) => point.payload?.[QDRANT_PAYLOAD_FIELDS.isStaged] === false,
        ),
      ).toBe(true);
      await expect(
        qdrant.countPoints(data.documentId, data.organizationId),
      ).resolves.toBe(live.length);

      return live.map((row) => row.contentText);
    };

    /** The first version, indexed; returns its texts and point ids. */
    const indexed = async () => {
      const data = await queueDocument();
      await expect(processor.process(data)).resolves.toBe('INDEXED');
      const texts = await expectOneVersion(data);
      const { live } = await rowsOf(data.documentId);
      fx.embeddings.reset();

      return {
        data,
        texts,
        pointIds: live.map((row) => row.vectorPointId as string),
      };
    };

    /** Holds every embedding call until `release()`. */
    const holdEmbedder = () => {
      const real = fx.embeddings.embedBatch.bind(fx.embeddings);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const arrived = new Promise<void>((resolve) => (reached = resolve));
      faults.replace(
        fx.embeddings,
        'embedBatch',
        async (texts: readonly EmbeddingInput[], model: string) => {
          reached();
          await gate;
          return real(texts, model);
        },
      );

      return { arrived, release };
    };

    /** Allows the first `batches` budget checks, then answers "at the cap". */
    const capAfter = (batches: number) => {
      const ledger = fx.moduleRef.get(AiLedgerService);
      const real = ledger.checkBudget.bind(ledger);
      const cap = { allowed: batches };
      faults.replace(ledger, 'checkBudget', async (...args) => {
        if (cap.allowed <= 0) {
          return { allowed: false } as Awaited<ReturnType<typeof real>>;
        }
        cap.allowed -= 1;
        return real(...args);
      });

      return cap;
    };

    const statusOf = async (data: { documentId: string }) =>
      (
        await fx.prisma.document.findUniqueOrThrow({
          where: { id: data.documentId },
        })
      ).status;

    const jobOf = (data: { ingestionJobId: string }) =>
      fx.prisma.ingestionJob.findUniqueOrThrow({
        where: { id: data.ingestionJobId },
      });

    it('**answers from the old version only while held mid-run, then from the new one only**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(2, 'Revised'));
      const hold = holdEmbedder();
      const rerun = await requeue(old.data);

      const running = processor.process(rerun);
      await hold.arrived;

      const { live, staged } = await rowsOf(old.data.documentId);
      expect(live.map((row) => row.contentText)).toEqual(old.texts);
      expect(staged.length).toBeGreaterThan(0);
      expect(staged.some((row) => old.texts.includes(row.contentText))).toBe(
        false,
      );
      const points = await qdrant.retrieve(old.pointIds);
      expect(points).toHaveLength(old.pointIds.length);
      await expect(
        qdrant.countPoints(old.data.documentId, tenant.organizationId),
      ).resolves.toBe(old.pointIds.length);
      // Still answering, so still INDEXED; the job carries the run.
      await expect(statusOf(old.data)).resolves.toBe(DocumentStatus.INDEXED);
      expect((await jobOf(rerun)).status).toBe(IngestionJobStatus.EMBEDDING);

      hold.release();
      await expect(running).resolves.toBe('INDEXED');

      const now = await expectOneVersion(old.data);
      expect(now.some((text) => old.texts.includes(text))).toBe(false);
      await expect(qdrant.retrieve(old.pointIds)).resolves.toEqual([]);
    });

    it('**a replace refused at parsing leaves the old version in full**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(Buffer.from('tiny', 'utf8'));
      const rerun = await requeue(old.data);

      await expect(processor.process(rerun)).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );

      await expect(expectOneVersion(old.data)).resolves.toEqual(old.texts);
      await expect(statusOf(old.data)).resolves.toBe(DocumentStatus.INDEXED);
      expect((await jobOf(rerun)).status).toBe(IngestionJobStatus.FAILED);
    });

    it('**a replace failing at embedding on the last attempt leaves the old version and no staged data**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(40, 'Revised'));
      const real = fx.embeddings.embedBatch.bind(fx.embeddings);
      let call = 0;
      faults.replace(
        fx.embeddings,
        'embedBatch',
        async (texts: readonly EmbeddingInput[], model: string) => {
          call += 1;
          if (call === 2) throw new Error('embedding provider is down');
          return real(texts, model);
        },
      );
      const rerun = await requeue(old.data);

      await expect(processor.process(rerun)).rejects.toThrow(
        'embedding provider is down',
      );

      // Batch 1 reached Qdrant staged; the purge took it.
      expect(call).toBe(2);
      await expect(expectOneVersion(old.data)).resolves.toEqual(old.texts);
      await expect(statusOf(old.data)).resolves.toBe(DocumentStatus.INDEXED);
      expect((await jobOf(rerun)).status).toBe(IngestionJobStatus.FAILED);
    });

    it('**a replace canceled mid-embedding leaves the old version and no staged data**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(2, 'Revised'));
      const hold = holdEmbedder();
      const rerun = await requeue(old.data);

      const running = processor.process(rerun);
      await hold.arrived;
      await fx.prisma.ingestionJob.update({
        where: { id: rerun.ingestionJobId },
        data: { status: IngestionJobStatus.CANCELLED },
      });
      hold.release();

      await expect(running).resolves.toBe(INGESTION_OUTCOMES.CANCELLED);
      await expect(expectOneVersion(old.data)).resolves.toEqual(old.texts);
      await expect(statusOf(old.data)).resolves.toBe(DocumentStatus.INDEXED);
    });

    it('**a canceled run leaves the staged version to a successor that can still run**', async () => {
      // The successor builds from the same staged rows; purging under it
      // would leave it swapping in half a document.
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(2, 'Revised'));
      const hold = holdEmbedder();
      const rerun = await requeue(old.data);

      const running = processor.process(rerun);
      await hold.arrived;
      await fx.prisma.ingestionJob.update({
        where: { id: rerun.ingestionJobId },
        data: { status: IngestionJobStatus.CANCELLED },
      });
      await requeue(old.data);
      hold.release();

      await expect(running).resolves.toBe(INGESTION_OUTCOMES.CANCELLED);
      const { staged } = await rowsOf(old.data.documentId);
      expect(staged.length).toBeGreaterThan(0);
    });

    it('a purge that fails is logged, and the run still ends as it would have', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(Buffer.from('tiny', 'utf8'));
      faults.failOnce(
        qdrant,
        'purgeStagedPoints',
        new Error('qdrant is unreachable'),
      );
      const warn = jest.spyOn(Logger.prototype, 'warn');

      await expect(processor.process(await requeue(old.data))).resolves.toBe(
        INGESTION_OUTCOMES.REFUSED,
      );

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not purge the staged version'),
      );
      await expect(expectOneVersion(old.data)).resolves.toEqual(old.texts);
    });

    it('**a replace deferred at the cap halfway keeps the old version, and the resumed run embeds only the rest**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(40, 'Revised'));
      const cap = capAfter(1);
      const rerun = await requeue(old.data);

      await expect(processor.process(rerun)).resolves.toBe(
        INGESTION_OUTCOMES.DEFERRED,
      );

      const { live, staged } = await rowsOf(old.data.documentId);
      expect(live.map((row) => row.contentText)).toEqual(old.texts);
      expect(staged.filter((row) => row.vectorPointId !== null)).toHaveLength(
        EMBEDDING_BATCH_SIZE,
      );
      await expect(statusOf(old.data)).resolves.toBe(DocumentStatus.INDEXED);
      const waiting = await jobOf(rerun);
      expect(waiting.status).toBe(IngestionJobStatus.QUEUED);
      expect(waiting.waitingReason).toBe(IngestionWaitingReason.AI_ALLOWANCE);

      cap.allowed = Number.POSITIVE_INFINITY;
      fx.embeddings.reset();
      await expect(processor.process(rerun)).resolves.toBe('INDEXED');

      const resumed = fx.embeddings.calls.flatMap((batch) => batch.texts);
      expect(resumed).toHaveLength(staged.length - EMBEDDING_BATCH_SIZE);
      const now = await expectOneVersion(old.data);
      expect(now).toHaveLength(staged.length);
    });

    it('**a staged leftover with different text is purged and re-embedded, never reused**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(40, 'Draft'));
      const cap = capAfter(1);
      const rerun = await requeue(old.data);
      await expect(processor.process(rerun)).resolves.toBe(
        INGESTION_OUTCOMES.DEFERRED,
      );

      // Replaced again before the allowance returns: same indexes, new text.
      downloadObject.mockResolvedValue(variant(40, 'Final'));
      cap.allowed = Number.POSITIVE_INFINITY;
      fx.embeddings.reset();
      await expect(processor.process(rerun)).resolves.toBe('INDEXED');

      const embedded = new Set(
        fx.embeddings.calls.flatMap((batch) => batch.texts),
      );
      const now = await expectOneVersion(old.data);
      expect(now.every((text) => embedded.has(text))).toBe(true);
      expect(embedded.size).toBe(now.length);
    });

    it('**a run deferred under one provider and resumed under another embeds the kept rows again, into the new collection**', async () => {
      // The other provider's collection, as a second service on its alias.
      // Its own boot check sees no chunk with a vector, so it creates the
      // collection if this Qdrant has none for that model yet.
      const config = fx.moduleRef.get(ConfigService);
      const local = new QdrantService(
        {
          getOrThrow: (key: string) =>
            key === 'AI_EMBEDDING_PROVIDER'
              ? 'ollama'
              : config.getOrThrow<string>(key),
        } as unknown as ConfigService,
        {
          unscoped: () => ({
            documentChunk: { findFirst: () => Promise.resolve(null) },
          }),
        } as unknown as PrismaService,
      );
      await expect(local.ensureCollection()).resolves.toBe(true);

      const old = await indexed();
      try {
        downloadObject.mockResolvedValue(variant(40, 'Switched'));
        const cap = capAfter(1);
        const rerun = await requeue(old.data);
        await expect(processor.process(rerun)).resolves.toBe(
          INGESTION_OUTCOMES.DEFERRED,
        );
        const { staged } = await rowsOf(old.data.documentId);
        const embeddedBefore = staged.filter(
          (row) => row.vectorPointId !== null,
        );
        expect(embeddedBefore).toHaveLength(EMBEDDING_BATCH_SIZE);

        // AI_EMBEDDING_PROVIDER switched: every write now reaches the other
        // collection.
        for (const method of [
          'retrieve',
          'upsertChunks',
          'purgeStagedPoints',
          'swapDocumentPoints',
          'countPoints',
          'setDocumentScope',
          'deleteDocumentPoints',
        ] as const) {
          faults.replace(qdrant, method, ((...args: unknown[]) =>
            (local[method] as (...a: unknown[]) => unknown)(...args)) as never);
        }
        cap.allowed = Number.POSITIVE_INFINITY;
        fx.embeddings.reset();
        await expect(processor.process(rerun)).resolves.toBe('INDEXED');

        // Every chunk was embedded again: none was reused from the old collection.
        const resumed = fx.embeddings.calls.flatMap((batch) => batch.texts);
        expect(resumed).toHaveLength(staged.length);
        // And every live row's point is in the new collection.
        const { live } = await rowsOf(old.data.documentId);
        const points = await local.retrieve(
          live.map((row) => row.vectorPointId as string),
        );
        expect(points).toHaveLength(live.length);
      } finally {
        // The other collection lives in the Qdrant every suite shares: a
        // failing run must not leave points no test row will ever name.
        await local.deleteDocumentPoints(
          old.data.documentId,
          old.data.organizationId,
        );
      }
    });

    it('**a crash between the two halves of the swap, then the retry: one version, no orphaned point**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(2, 'Revised'));
      const real = qdrant.swapDocumentPoints.bind(qdrant);
      let crashed = false;
      faults.replace(qdrant, 'swapDocumentPoints', async (...args) => {
        await real(...args);
        if (crashed) return;
        crashed = true;
        throw new Error('crashed between the halves');
      });
      const rerun = await requeue(old.data);

      await expect(processor.process(rerun, false)).rejects.toThrow(
        'crashed between the halves',
      );
      // Postgres still holds the old version as live.
      const { live } = await rowsOf(old.data.documentId);
      expect(live.map((row) => row.contentText)).toEqual(old.texts);

      fx.embeddings.reset();
      await expect(processor.process(rerun)).resolves.toBe('INDEXED');

      // Every new point was kept, so the retry embedded nothing.
      expect(fx.embeddings.calls).toHaveLength(0);
      const now = await expectOneVersion(old.data);
      expect(now.some((text) => old.texts.includes(text))).toBe(false);
      await expect(qdrant.retrieve(old.pointIds)).resolves.toEqual([]);
    });

    it('**the same crash on the last attempt leaves orphaned points that the next run removes**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(2, 'Revised'));
      const real = qdrant.swapDocumentPoints.bind(qdrant);
      let crashed = false;
      faults.replace(qdrant, 'swapDocumentPoints', async (...args) => {
        await real(...args);
        if (crashed) return;
        crashed = true;
        throw new Error('crashed between the halves');
      });
      const rerun = await requeue(old.data);
      await expect(processor.process(rerun)).rejects.toThrow(
        'crashed between the halves',
      );

      await expect(processor.process(await requeue(old.data))).resolves.toBe(
        'INDEXED',
      );

      await expectOneVersion(old.data);
    });

    it('**a scope change mid-run reaches the new version**', async () => {
      const old = await indexed();
      downloadObject.mockResolvedValue(variant(2, 'Revised'));
      const hold = holdEmbedder();
      const rerun = await requeue(old.data);

      const running = processor.process(rerun);
      await hold.arrived;
      // What `setDocumentDepartments` does: the document, then the one writer.
      await fx.prisma.document.update({
        where: { id: old.data.documentId },
        data: {
          isOrganizationWide: false,
          departmentLinks: { create: { departmentId: tenant.departmentId } },
        },
      });
      await fx.moduleRef.get(ScopeWriterService).apply(
        old.data.documentId,
        tenant.organizationId,
        {
          isOrganizationWide: false,
          departmentIds: [tenant.departmentId],
          isDeleted: false,
        },
        { isOrganizationWide: true, departmentIds: [], isDeleted: false },
      );
      hold.release();
      await expect(running).resolves.toBe('INDEXED');

      await expectOneVersion(old.data);
      const { live } = await rowsOf(old.data.documentId);
      expect(
        live.every(
          (row) =>
            !row.isOrganizationWide &&
            row.departmentIds.join() === tenant.departmentId,
        ),
      ).toBe(true);
      const points = await qdrant.retrieve(
        live.map((row) => row.vectorPointId as string),
      );
      expect(
        points.every(
          (point) =>
            point.payload?.[QDRANT_PAYLOAD_FIELDS.isOrganizationWide] ===
              false &&
            JSON.stringify(
              point.payload?.[QDRANT_PAYLOAD_FIELDS.departmentIds],
            ) === JSON.stringify([tenant.departmentId]),
        ),
      ).toBe(true);
    });
  });
});
