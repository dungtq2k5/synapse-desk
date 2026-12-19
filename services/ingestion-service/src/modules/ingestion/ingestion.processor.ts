import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  AiGenerationPurpose,
  AiGenerationStatus,
  AiSurface,
  DOCUMENT_PATTERNS,
  DocumentFlagResolution,
  DocumentFlagSeverity,
  DocumentFlagType,
  DocumentStatus,
  EMBEDDING_BATCH_SIZE,
  IngestionErrorCode,
  IngestionJobStatus,
  IngestionStage,
  IngestionWaitingReason,
  MAX_CHUNKS_PER_DOCUMENT,
  QDRANT_UPSERT_BATCH,
  RESUMABLE_INGESTION_STATUSES,
  SupersededReason,
  TERMINAL_INGESTION_STATUSES,
  estimateCostMicros,
  parseOcrLanguages,
  systemContext,
  type DocumentFileType,
  type AiModel,
} from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import {
  INGESTION_OUTCOMES,
  type IngestionOutcome,
} from '../../common/configs/ingestion.config';
import { setStatusUnlessLive } from '../../common/live-version';
import {
  PrismaService,
  type ScopedClient,
  type ScopedTransaction,
} from '../prisma/prisma.service';
import { ConflictCheckQueueService } from './conflict-check-queue.service';
import { StorageReferenceService } from '../storage-client/storage-reference.service';
import {
  AiLedgerService,
  embeddingBillingKey,
} from '../ai-ledger/ai-ledger.service';
import { AiSettingsService } from '../ai-settings/ai-settings.service';
import { QdrantService, ChunkPoint } from '../qdrant/qdrant.service';
import { DocumentEventPublisher } from '../events/document-event.publisher';
import {
  EMBEDDING_CLIENT,
  EmbeddingClient,
  EmbeddingResult,
  RateLimited,
  type EmbeddingInput,
} from '../embeddings/embedding.contract';
import {
  DocumentParserService,
  ParsedDocument,
} from './document-parser.service';
import { MAX_OCR_PAGES } from './ocr.service';
import { Chunk, DocumentChunkerService } from './document-chunker.service';
import { OfficeFileTooLarge } from './office-zip';
import { DocumentFlagWriter } from '../scheduled/document-flag-writer';

/**
 * How many rate-limit waits one embedding batch gets before the attempt
 * fails. At Gemini's usual 7–10 s, about a minute; a hard quota then reaches
 * BullMQ's retry instead of holding a worker forever.
 */
export const EMBEDDING_RATE_LIMIT_WAITS = 6;

export type IngestionJobData = {
  organizationId: string;
  documentId: string;
  ingestionJobId: string;
  objectPath: string;
  fileType: DocumentFileType;
  /**
   * ISO 639-1 codes for OCR.
   *
   * Optional because jobs enqueued before this field existed are still in
   * Redis, and a worker that crashed on them would stall every document behind
   * them. Absent reads as "not specified", which is what it was.
   */
  ocrLanguages?: string[];
};

/** Raised when the tenant is out of AI budget. Not a failure — a deferral. */
class BudgetExhausted extends Error {}

/**
 * Raised when the job row reached a terminal status underneath the worker.
 *
 * Handled by `process()`, which returns `'CANCELLED'`. It must never reach
 * `fail()` or escape the processor.
 */
export class JobNoLongerRunnableError extends Error {
  constructor(ingestionJobId: string) {
    super(`Ingestion job ${ingestionJobId} is no longer runnable`);
  }
}

/**
 * Raised when a document would produce more chunks than the ceiling allows.
 *
 * **Terminal by construction, and that is the whole point of the type.** It is
 * caught above the generic arm and returns rather than rethrows, because
 * `attempts: 3` on a deterministic failure spends the embedding budget twice
 * more on a document that cannot succeed. `MAX_CHUNKS_PER_DOCUMENT`'s docblock
 * carries the arithmetic; this carries the retry decision.
 *
 * Same shape as `BudgetExhausted`, `JobNoLongerRunnableError`, `ExportTooLarge`
 * and `UnprocessableMessage` — a typed error caught above the retrying arm,
 * which is now the fourth time this codebase has wanted one.
 */
class DocumentTooComplex extends Error {
  constructor(chunks: number) {
    super(
      `Document produces ${chunks.toLocaleString()} chunks, over the ` +
        `${MAX_CHUNKS_PER_DOCUMENT.toLocaleString()} ceiling. Split it into ` +
        `smaller documents — retrying will not change the outcome.`,
    );
  }
}

/**
 * Raised when a document parses to no text at all.
 *
 * **A named failure rather than a silent success.** It reaches `fail()` like
 * any other error, so the reason lands in `ingestion_jobs.error_log`, which is
 * where a Knowledge Manager looking at a stuck document will actually find it.
 *
 * The wording names the likely cause rather than describing the symptom: for a
 * PDF, no extractable text almost always means the pages are images. Saying so
 * is the cheap half of the scanned-PDF detection that OCR would complete.
 */
class NoExtractableText extends Error {
  constructor(fileType: DocumentFileType) {
    super(
      fileType === 'pdf'
        ? // **The advice changed because the system changed.**
          // It used to end "run OCR on it first", which stops making sense
          // once we run OCR ourselves: by the time a PDF reaches this error,
          // every image page has been rasterized and read and still produced
          // nothing.
          //
          // So the actionable input is LANGUAGE, because it is the one thing
          // the uploader controls and the most likely cause — tesseract given
          // the wrong language does not fail, it returns confident nonsense
          // that then falls below the chunker's minimum.
          'OCR found no readable text in this document. If it is not in ' +
            'English, re-upload it specifying its language.'
        : `No extractable text was found in this ${fileType} document.`,
    );
  }
}

/**
 * Raised when a document needed OCR and OCR is not installed on this deployment.
 *
 * **Separate from `NoExtractableText` because the reader is different.** That
 * error tells an uploader their file might be in the wrong language, which is
 * advice they can act on. Here the file is fine and the server is not, so the
 * same advice sends a Knowledge Manager to re-upload a document that will fail
 * again identically — and, worse, leaves nobody looking at the actual fault.
 *
 * @param pageCount how many pages needed OCR and could not get it.
 */
class OcrUnavailable extends Error {
  constructor(pageCount: number) {
    super(
      `This document needs OCR for ${pageCount} page(s) and OCR is not ` +
        'available on this deployment. This is a server configuration ' +
        'problem, not a problem with the file — no re-upload will change it. ' +
        'Contact your administrator.',
    );
  }
}

/**
 * Raised when the embedding provider refused or didn't answer.
 *
 * Retried like any generic failure (a provider outage passes); its own type so
 * the job records `PROVIDER_FAILURE` rather than `OTHER`.
 */
class ProviderFailure extends Error {
  constructor(cause: unknown) {
    super(`The embedding provider failed: ${formatErrorMsg(cause)}`, {
      cause,
    });
  }
}

/**
 * Raised when the worker began closing: between two embedding batches, or
 * during a rate-limit wait. Neither point has an unbilled call in flight, so
 * stopping there repeats no provider call; the batches already written stay.
 */
class WorkerClosing extends Error {
  constructor() {
    super(
      'The worker shut down between embedding batches; the job resumes where it stopped.',
    );
  }
}

/** The code a reader acts on, for an error the processor caught. */
function errorCodeOf(error: unknown): IngestionErrorCode {
  if (error instanceof DocumentTooComplex) return IngestionErrorCode.TOO_LONG;
  if (error instanceof OfficeFileTooLarge) {
    return IngestionErrorCode.TOO_LARGE_WHEN_OPENED;
  }
  if (error instanceof NoExtractableText) {
    return IngestionErrorCode.NO_READABLE_TEXT;
  }
  if (error instanceof OcrUnavailable) {
    return IngestionErrorCode.OCR_UNAVAILABLE;
  }
  if (error instanceof ProviderFailure) {
    return IngestionErrorCode.PROVIDER_FAILURE;
  }
  return IngestionErrorCode.OTHER;
}

/**
 * `QUEUED → PARSING → CHUNKING → EMBEDDING → COMPLETED | FAILED`.
 *
 * Four orderings here are load-bearing and each has a failure behind it:
 *
 *   - **The new version is built staged and swapped in at the end.** Every
 *     reader skips staged chunks, so until the swap the document answers from
 *     its live version in full, and a run that stops before it (refused,
 *     deferred, failed, canceled) leaves that version as it was.
 *   - **Chunk rows are written BEFORE the Qdrant upsert, and
 *     `vector_point_id` is written back AFTER it.** Reversed, a failed upsert
 *     leaves Postgres claiming vectors that were never stored, and nothing
 *     downstream can tell — the lexical arm would happily return chunks the
 *     semantic arm cannot see. This is why the column is nullable at all.
 *   - **Over budget leaves the job `QUEUED`, never `FAILED`** (RDM §1.14). A
 *     tenant who overspent on chat should not also lose document onboarding,
 *     and failing discards parsing work already done.
 *   - **Every embedding batch is charged before it is recorded.** The charge is
 *     awaited; the row is fire-and-forget. Merging them makes the increment
 *     asynchronous and reopens the burst hole the counter exists to close.
 */
@Injectable()
export class IngestionProcessor {
  private readonly logger = new Logger(IngestionProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageReferenceService,
    private readonly parser: DocumentParserService,
    private readonly chunker: DocumentChunkerService,
    private readonly flags: DocumentFlagWriter,
    private readonly qdrant: QdrantService,
    private readonly ledger: AiLedgerService,
    private readonly aiSettings: AiSettingsService,
    private readonly events: DocumentEventPublisher,
    private readonly conflicts: ConflictCheckQueueService,
    @Inject(EMBEDDING_CLIENT) private readonly embeddings: EmbeddingClient,
  ) {}

  /**
   * Runs one document end to end.
   *
   * Returns `'DEFERRED'` when the tenant is at the AI cap, so the queue layer
   * can leave the job alone rather than retrying it into a failure. A thrown
   * error means a genuine failure and is recorded as one.
   *
   * @param lastAttempt whether this is BullMQ's last attempt at the job. Only
   *   the last attempt's failure purges the staged version; an earlier one
   *   leaves it for the retry to reuse.
   * @param closing aborted when the worker begins closing: the run stops at
   *   the next embedding batch, or cuts a rate-limit wait short, and returns
   *   `'INTERRUPTED'`.
   */
  async process(
    data: IngestionJobData,
    lastAttempt = true,
    closing?: AbortSignal,
  ): Promise<IngestionOutcome> {
    const { documentId, ingestionJobId, organizationId } = data;
    // The stage the job is in, for `failed_stage` if it fails.
    let stage = IngestionStage.PARSING;

    try {
      await this.setPhase(
        organizationId,
        ingestionJobId,
        IngestionJobStatus.PARSING,
        documentId,
        DocumentStatus.PROCESSING,
      );

      const bytes = await this.storage.downloadObject(
        data.objectPath,
        organizationId,
      );
      const parsed = await this.parser.parse(
        bytes,
        data.fileType,
        // From the EVENT, not a database read. `objectPath` and
        // `fileType` are there for the same reason: the worker needs no lookup
        // to start, and this service's only document read happens later,
        // inside `stageChunks`.
        //
        // Narrowed HERE, once, and by parsing rather than casting. The column
        // and the wire are both `string[]` and cannot be otherwise; a cast at
        // the tesseract lookup instead would let an unrecognized code drop out
        // of `-l` and OCR the document in English with nothing reporting it.
        // A throw here is a FAILED job carrying the bad code, which is the
        // same trade `NoExtractableText` makes for the neighboring case.
        //
        // `?? []` is load-bearing on THIS type and dead on the proto message:
        // `IngestionJobData.ocrLanguages` is optional for the pre-field jobs
        // still sitting in Redis, while ts-proto emits `repeated string` as a
        // non-optional `string[]`.
        parseOcrLanguages(data.ocrLanguages ?? []),
      );

      stage = IngestionStage.CHUNKING;
      await this.setJobStatus(
        ingestionJobId,
        IngestionJobStatus.CHUNKING,
        this.prisma.scoped(systemContext(organizationId)),
      );
      const chunks = await this.chunker.chunk(parsed.pages);

      // Before `stageChunks` and before any embedding call: the ceiling
      // exists to stop the spend, so checking it after paying is checking
      // nothing.
      if (chunks.length > MAX_CHUNKS_PER_DOCUMENT) {
        throw new DocumentTooComplex(chunks.length);
      }

      if (chunks.length === 0) {
        // Found by counting chunks, but decided by the parse: the file has no
        // text a reader could fix by anything but a new file, so it failed at
        // parsing.
        stage = IngestionStage.PARSING;

        // **FAILED, with a reason a human can act on.**
        //
        // This used to report INDEXED, reasoning that FAILED "would send
        // someone hunting for a bug". That holds for a GENERIC failure and not
        // for a named one, and the tenant-visible consequence was the problem:
        // a Knowledge Manager uploads a scanned handbook, the system reports it
        // indexed, and it returns nothing in search forever. A log line is not
        // a feedback channel to the person who caused it.
        //
        // Naming "scanned" is the cheap half of the scanned-PDF detection that
        // argues for before OCR exists: a document that parses to no text at
        // all is almost certainly an image, and saying so converts a silent
        // wrong answer into an actionable one.
        //
        // Unless the reason is the deployment. A page that reached OCR and
        // failed on `binary_missing` did not fail because of its language, and
        // telling the uploader to re-upload in another language is advice that
        // cannot work and points away from the real fault.
        const unreadable = parsed.failedPages.filter(
          (page) => page.reason === 'binary_missing',
        );
        if (unreadable.length > 0) {
          // At `error`, per document, and not only once at boot. The boot
          // warning reaches whoever deployed the service — but it is one line
          // in a stream nobody re-reads, and by the time tenants are failing it
          // has scrolled away. This one lives as long as the fault does.
          this.logger.error(
            `Document ${data.documentId}: OCR is unavailable on this ` +
              `deployment; ${unreadable.length} page(s) could not be read`,
          );
          throw new OcrUnavailable(unreadable.length);
        }

        throw new NoExtractableText(data.fileType);
      }

      const scope = await this.stageChunks(data, chunks);

      stage = IngestionStage.EMBEDDING;
      await this.setJobStatus(
        ingestionJobId,
        IngestionJobStatus.EMBEDDING,
        this.prisma.scoped(systemContext(organizationId)),
      );
      await this.embedAndUpsert(data, scope, closing);

      // Once more before the swap: a cancellation that landed while the
      // batches were embedding stops here, and the live version stays.
      await this.setJobStatus(
        ingestionJobId,
        IngestionJobStatus.EMBEDDING,
        this.prisma.scoped(systemContext(organizationId)),
      );
      await this.swap(documentId, organizationId, data.objectPath);

      // **After chunking, because that is where the SECOND drop happens** —
      // `document-chunker.service.ts` discards any chunk under
      // `MIN_CHUNK_TOKENS`, so a page that OCR'd to eight tokens survived the
      // parser, counted as a success, and vanished anyway. Checking the parser's
      // output alone would have reported that document as complete.
      //
      // After the swap, because the flag describes the live version: a run
      // that stops earlier leaves the live version and its flags as they were.
      await this.reportMissingPages(data, parsed, chunks);

      await this.complete(data, chunks.length);
      // A new version is live: check it against the other documents. Best
      // effort; an unqueued check is found by the nightly sweep.
      await this.conflicts.enqueue(documentId);
      return INGESTION_OUTCOMES.INDEXED;
    } catch (error) {
      if (error instanceof WorkerClosing) {
        // Back to plain QUEUED, with no error and no waiting reason: nothing
        // went wrong with the file, and the web reads RETRYING as "a
        // problem". The staged version stays, so the next run pays only for
        // the batches not yet embedded.
        await this.requeueInterrupted(data);
        this.logger.log(
          `Ingestion of ${documentId} stopped between batches: the worker is closing`,
        );

        return INGESTION_OUTCOMES.INTERRUPTED;
      }

      if (error instanceof JobNoLongerRunnableError) {
        // Returned, not rethrown: `attempts: 3` means a throw here is two more
        // re-runs and a failed-set entry that reads like a genuine failure.
        this.logger.log(
          `Ingestion of ${documentId} stopped: job ${ingestionJobId} is no longer runnable`,
        );
        await this.purgeStaged(data);

        return INGESTION_OUTCOMES.CANCELLED;
      }

      if (
        error instanceof DocumentTooComplex ||
        error instanceof OfficeFileTooLarge ||
        error instanceof NoExtractableText ||
        error instanceof OcrUnavailable
      ) {
        // **One arm because it is one rule: a DETERMINISTIC refusal does not
        // retry.** Both are decided by the document's own bytes against fixed
        // settings — the same file, the same chunker and the same OCR languages
        // reach the same verdict on attempt three.
        //
        // `fail()` so the reason lands in `ingestion_jobs.error_log` where a
        // Knowledge Manager will find it — then RETURN, so BullMQ records one
        // failure rather than three.
        //
        // What each retry would waste differs, and neither is free.
        // `DocumentTooComplex` is raised before any embedding call, so a rethrow
        // re-chunks. `NoExtractableText` is raised AFTER the parse, so a rethrow
        // re-rasterizes and re-OCRs every image page — up to
        // `MAX_OCR_PAGES_PER_DOCUMENT` of them — which is the most expensive
        // path in the pipeline, spent to reach a conclusion that cannot change.
        //
        // `OcrUnavailable` is deterministic for a different reason: not the
        // bytes but the deployment. `OcrService` memoises its probe for the life
        // of the process, so attempts two and three re-read the same cached
        // `false` — and installing tesseract is a deploy, which replaces the
        // process anyway. A retry cannot observe the fix even after it lands.
        await this.fail(data, error, stage);
        await this.purgeStaged(data);
        this.logger.warn(`Refused ${documentId}: ${formatErrorMsg(error)}`);

        return INGESTION_OUTCOMES.REFUSED;
      }

      if (error instanceof BudgetExhausted) {
        // Back to QUEUED, and a document without a live version back to
        // PENDING. Both are honest: nothing is wrong, the work is simply
        // waiting for the cycle to roll. The staged version stays, so the
        // resumed run pays only for the batches not yet embedded.
        //
        // `setJobStatus` can refuse, and a throw raised inside a catch block
        // escapes the handler — which is the retried-job outcome the CANCELLED
        // arm above exists to avoid.
        try {
          await this.setPhase(
            organizationId,
            ingestionJobId,
            IngestionJobStatus.QUEUED,
            documentId,
            DocumentStatus.PENDING,
            IngestionWaitingReason.AI_ALLOWANCE,
          );
        } catch (deferralError) {
          if (deferralError instanceof JobNoLongerRunnableError) {
            this.logger.log(
              `Ingestion of ${documentId} was canceled while deferring at the AI cap`,
            );
            await this.purgeStaged(data);

            return INGESTION_OUTCOMES.CANCELLED;
          }

          throw deferralError;
        }

        this.logger.log(
          `Deferred ingestion of ${documentId}: organization ${organizationId} is at the AI cap`,
        );
        return INGESTION_OUTCOMES.DEFERRED;
      }

      // **Only the last attempt fails.** An earlier one waits for BullMQ's
      // retry: the job back to QUEUED with the error on it, the document left
      // PROCESSING, nothing published. Still rethrown, which is what makes
      // BullMQ retry it.
      if (lastAttempt) {
        await this.fail(data, error, stage);
        await this.purgeStaged(data);
      } else {
        await this.waitForRetry(data, error, stage);
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------

  /**
   * **Every page is either in the corpus or recorded as missing.**
   *
   * Two silent drops sit between a PDF and the index, and they fail
   * identically from outside — the document reports INDEXED while three of its
   * pages are simply not searchable, forever:
   *
   *   1. the parser drops a page OCR could not read, or never tried past
   *      `MAX_OCR_PAGES_PER_DOCUMENT`;
   *   2. the chunker drops a chunk under `MIN_CHUNK_TOKENS`, so a page that
   *      OCR'd to eight tokens vanishes having been counted a success.
   *
   * Comparing page numbers in the CHUNK ROWS against the count the parser saw
   * catches both at once, which is why the check lives here rather than being
   * instrumented at each drop.
   *
   * **A flag, never a failure.** A 200-page handbook with three unreadable
   * pages is 197 pages of value; discarding it to signal three is a bad trade.
   * Index what worked, and put the rest on a worklist a human already reviews.
   */
  private async reportMissingPages(
    data: IngestionJobData,
    parsed: ParsedDocument,
    chunks: Chunk[],
  ): Promise<void> {
    // Formats without pagination have nothing to check — a DOCX has no pages
    // until something paginates it, so `pageCount` is 0 and there is no page
    // that could have gone missing.
    if (parsed.pageCount === 0) return;

    const indexed = new Set(
      chunks
        .map((chunk) => chunk.pageNumber)
        .filter((page): page is number => page !== null),
    );

    const missing = Array.from(
      { length: parsed.pageCount },
      (_, index) => index + 1,
    ).filter((page) => !indexed.has(page));

    if (missing.length === 0) {
      // **Not just "nothing to raise" — something to CLOSE.** A document whose
      // pages were unreadable and now are not leaves an open flag behind, and
      // nothing else closes it: resolution is otherwise a human act. An
      // unresolved flag would then mean "no human has looked", not "pages are
      // still missing" — which is a worklist item nobody can action and, for
      // any reader-facing signal derived from it, a warning that never clears.
      await this.flags.resolveSystem(
        data.organizationId,
        data.documentId,
        DocumentFlagType.PAGES_NOT_INDEXED,
      );
      return;
    }

    // **Through the shared policy, not a bare `create`** — `DocumentFlagWriter`
    // excludes documents that already have this flag open AND those where a
    // human resolved one. Both matter here and neither is hypothetical: BullMQ
    // retries this job, and the flag is written before the steps that can still
    // fail, so a bare insert puts the same finding on the worklist twice for
    // one document. And a Knowledge Manager who confirmed the appendix really
    // is a photograph would have that dismissal overturned by the next
    // re-ingestion — which is precisely what that service's docblock argues
    // destroys trust in the worklist.
    await this.flags.raise(
      data.organizationId,
      DocumentFlagType.PAGES_NOT_INDEXED,
      // **WARNING, not the INFO default.** A Knowledge Manager scanning the
      // worklist should see "part of this document is not searchable" above the
      // `UNRETRIEVED` noise, and a one-word omission is what would bury it.
      DocumentFlagSeverity.WARNING,
      [
        {
          documentId: data.documentId,
          // **Page numbers and counts, never document text.** `detail` is
          // `@db.Text` and operator-facing, which puts it under the same rule
          // as `error_log` — and it is the field most likely to grow a helpful
          // excerpt later. "page 7 read as: …" is exactly the improvement
          // somebody ships without noticing they have put tenant content on an
          // operator's screen.
          detail:
            `${missing.length} of ${parsed.pageCount} page(s) could not be indexed: ` +
            `${summarizePages(missing)}. ${explainMissingPages(missing, parsed)}`,
        },
      ],
    );

    this.logger.warn(
      `Document ${data.documentId}: ${missing.length}/${parsed.pageCount} pages not indexed`,
    );

    // **The mixed document needs the error line MORE than the refused one.** A
    // fully scanned upload fails loudly and someone comes looking; this one
    // reports INDEXED, and the only other trace of the server fault is a flag
    // on a tenant's worklist that no operator reads. `warn` above is about the
    // pages; this is about the deployment.
    const unavailable = parsed.failedPages.filter(
      (page) => page.reason === 'binary_missing',
    );
    if (unavailable.length > 0) {
      this.logger.error(
        `Document ${data.documentId}: OCR is unavailable on this deployment; ` +
          `${unavailable.length} page(s) could not be read`,
      );
    }
  }

  /**
   * The new version's chunk rows, written staged beside the live ones.
   *
   * Each row carries the four scope columns copied from the parent. A chunk
   * with a NULL `organization_id` is a chunk no tenant filter excludes — the
   * lexical arm's half of the boundary is these four columns, so writing them
   * is not bookkeeping, it is the security precondition.
   *
   * **An earlier run's staged rows are reused where they still fit.** A staged
   * row whose index and text match the new chunk, and whose point is in the
   * collection this run writes to, already has its vector: the same text
   * embeds the same under one model. A deferral resumed at the cycle roll, or
   * a retry after a provider failure, then pays only for the batches not yet
   * embedded. Every other staged row and point is a leftover (a different
   * file, a crashed run) and is purged.
   *
   * **"In the collection this run writes to" is checked, not assumed.** A run
   * embedded under one provider and resumed after `AI_EMBEDDING_PROVIDER`
   * switched has its points in the OTHER model's collection; reused, those
   * rows would go live with no point here. So they are leftovers too: deleted
   * and created again, which puts them back in the embed loop.
   *
   * Rows first, then points: a row whose point is gone must never survive, or
   * the next run would keep it and the swap would make a vector-less chunk
   * live. A point whose row is gone is invisible and the next purge takes it.
   *
   * Never touches the live version.
   */
  private async stageChunks(data: IngestionJobData, chunks: Chunk[]) {
    const db = this.prisma.scoped(systemContext(data.organizationId));
    const { documentId, organizationId } = data;
    const scope = { organizationId, ...(await this.readScope(documentId)) };

    const texts = new Map(
      chunks.map((chunk) => [chunk.chunkIndex, chunk.contentText]),
    );
    const staged = await db.documentChunk.findMany({
      where: { documentId, isStaged: true },
      select: {
        id: true,
        chunkIndex: true,
        contentText: true,
        vectorPointId: true,
      },
    });
    const fitting = staged.filter(
      (row) =>
        row.vectorPointId !== null &&
        texts.get(row.chunkIndex) === row.contentText,
    );
    // One read of the candidates in this run's collection: a point that is
    // elsewhere (embedded before a provider switch) doesn't count.
    const present = new Set(
      (
        await this.qdrant.retrieve(
          fitting.map((row) => row.vectorPointId as string),
        )
      ).map((point) => String(point.id)),
    );
    const kept = fitting.filter((row) =>
      present.has(row.vectorPointId as string),
    );
    const keptIndexes = new Set(kept.map((row) => row.chunkIndex));

    await db.$transaction([
      db.documentChunk.deleteMany({
        where: {
          documentId,
          isStaged: true,
          id: { notIn: kept.map((row) => row.id) },
        },
      }),
      db.documentChunk.createMany({
        data: chunks
          .filter((chunk) => !keptIndexes.has(chunk.chunkIndex))
          .map((chunk) => ({
            documentId,
            chunkIndex: chunk.chunkIndex,
            contentText: chunk.contentText,
            pageNumber: chunk.pageNumber,
            tokenCount: chunk.tokenCount,
            isStaged: true,
            ...scope,
          })),
      }),
    ]);

    await this.qdrant.purgeStagedPoints(
      documentId,
      organizationId,
      kept.map((row) => row.vectorPointId as string),
    );

    return scope;
  }

  /**
   * Makes the staged version live and deletes the one it replaces.
   *
   * **Qdrant first, then Postgres,** because of what a search sees between the
   * two. Qdrant first: the vector arm returns the new points, hydration reads
   * their (still staged) rows by id, and the lexical arm still returns the old
   * version — mixed for a moment, never empty. Postgres first would leave the
   * vector arm's hits pointing at deleted rows, so it would answer nothing for
   * the document until Qdrant caught up.
   *
   * Each half works by filter on the document, deleting only live data and
   * flipping only staged data, so a re-run converges from a crash between
   * them: the purge skips live data, and the next swap repeats both halves.
   *
   * **And the file follows the version.** When this run built a replace's
   * pending file (`objectPath`), the same transaction makes that file the
   * live one and resolves the old version's open flags as
   * `DOCUMENT_REPLACED`; the old file is superseded after the commit. A run
   * over the live file (a reindex) moves nothing.
   */
  private async swap(
    documentId: string,
    organizationId: string,
    objectPath: string,
  ) {
    const db = this.prisma.scoped(systemContext(organizationId));
    // Read again rather than reused from `stageChunks`: a scope change while
    // the batches were embedding reached the rows, not the points of a batch
    // upserted after it. Both halves stamp it.
    const scope = await this.readScope(documentId);
    await this.qdrant.swapDocumentPoints(documentId, organizationId, scope);

    const replaced = await db.$transaction(async (tx) => {
      await tx.documentChunk.deleteMany({
        where: { documentId, isStaged: false },
      });
      await tx.documentChunk.updateMany({
        where: { documentId, isStaged: true },
        data: { isStaged: false, ...scope },
      });

      const document = await tx.document.findUniqueOrThrow({
        where: { id: documentId },
      });
      if (document.pendingFileUrl !== objectPath) return null;

      await tx.document.update({
        where: { id: documentId },
        data: {
          fileUrl: document.pendingFileUrl,
          fileType: document.pendingFileType!,
          fileSizeBytes: document.pendingFileSizeBytes!,
          fileHash: document.pendingFileHash!,
          // The file's own date, which `OUTDATED` counts from.
          fileUpdatedAt: new Date(),
          pendingFileUrl: null,
          pendingFileType: null,
          pendingFileSizeBytes: null,
          pendingFileHash: null,
        },
      });
      // `resolvedAt: null` guards it: a flag a human already closed keeps
      // their resolution and comment. Before the new version's own flags,
      // which `reportMissingPages` raises after this.
      await tx.documentFlag.updateMany({
        where: { documentId, resolvedAt: null },
        data: {
          resolvedAt: new Date(),
          resolution: DocumentFlagResolution.DOCUMENT_REPLACED,
          // NULL: nobody decided these individually; the resolution says
          // what closed them.
          resolvedById: null,
        },
      });

      return document.fileUrl;
    });

    // After the commit: an event a rollback erases is one no consumer can
    // un-handle, and here it would delete the file still answering.
    if (replaced) {
      this.storage.emitSuperseded(replaced, SupersededReason.REPLACED);
    }
  }

  /** The scope columns a chunk copies from its document, beside its tenant. */
  private async readScope(documentId: string) {
    const document = await this.prisma
      .unscoped('job by row id')
      .document.findUniqueOrThrow({
        where: { id: documentId },
        include: { departmentLinks: { select: { departmentId: true } } },
      });

    return {
      isOrganizationWide: document.isOrganizationWide,
      departmentIds: document.departmentLinks.map((link) => link.departmentId),
      isDeleted: document.deletedAt !== null,
    };
  }

  /**
   * Removes a run's staged version once nothing will finish it. Best effort:
   * a leftover is invisible, and the next run purges or reuses it.
   *
   * Skipped while another job for the document can still run — a retry
   * queued after a cancellation builds its staged version from the same
   * rows, and purging under it would leave it swapping in half a document.
   */
  private async purgeStaged(data: IngestionJobData): Promise<void> {
    const db = this.prisma.scoped(systemContext(data.organizationId));
    const { documentId, organizationId, ingestionJobId } = data;
    try {
      const successor = await db.ingestionJob.count({
        where: {
          documentId,
          id: { not: ingestionJobId },
          status: { in: [...RESUMABLE_INGESTION_STATUSES] },
        },
      });
      if (successor > 0) return;

      await db.documentChunk.deleteMany({
        where: { documentId, isStaged: true },
      });
      await this.qdrant.purgeStagedPoints(documentId, organizationId);
    } catch (error) {
      this.logger.warn(
        `Could not purge the staged version of ${documentId}: ${formatErrorMsg(error)}`,
      );
    }
  }

  /**
   * Embed in batches, upsert, then write `vector_point_id` back.
   *
   * The gate is checked ONCE per batch rather than once per document, so a
   * tenant who crosses the cap halfway through a large document stops there
   * with half its chunks indexed.
   *
   * `vector_point_id` is nullable so that a staged chunk without one is a chunk
   * whose upsert never happened — which is what keeps Postgres from claiming
   * vectors that are not there, and what lets the next run skip the chunks
   * that have one.
   *
   * **A closing worker stops between batches,** never inside one: a batch's
   * provider call is billed, and a cut after it means the retry calls and
   * charges again.
   */
  private async embedAndUpsert(
    data: IngestionJobData,
    scope: {
      organizationId: string;
      isOrganizationWide: boolean;
      departmentIds: string[];
      isDeleted: boolean;
    },
    closing?: AbortSignal,
  ): Promise<void> {
    const db = this.prisma.scoped(systemContext(data.organizationId));
    const settings = await this.aiSettings.settingsFor(data.organizationId);

    // The staged chunks not yet embedded: `stageChunks` kept the ones an
    // earlier run of this version already paid for.
    const pending = await db.documentChunk.findMany({
      where: {
        documentId: data.documentId,
        isStaged: true,
        vectorPointId: null,
      },
      orderBy: { chunkIndex: 'asc' },
      select: {
        id: true,
        chunkIndex: true,
        contentText: true,
        tokenCount: true,
      },
    });

    for (let start = 0; start < pending.length; start += EMBEDDING_BATCH_SIZE) {
      if (closing?.aborted) throw new WorkerClosing();
      const batch = pending.slice(start, start + EMBEDDING_BATCH_SIZE);

      const decision = await this.ledger.checkBudget(
        data.organizationId,
        AiSurface.INGESTION_EMBEDDING,
        systemContext(data.organizationId),
      );
      if (!decision.allowed) throw new BudgetExhausted();

      const startedAt = Date.now();
      const result = await this.embedWaitingOutRateLimits(
        batch.map((chunk) => ({
          text: chunk.contentText,
          tokenCount: chunk.tokenCount,
        })),
        settings.embeddingModel,
        closing,
      );

      // CHARGE first, awaited. One INCRBY, and the only thing standing between
      // a burst of concurrent jobs and all of them passing a stale gate.
      //
      // **Keyed to the batch:** a retry that repeats this batch (a cut after
      // the charge, before the write-back) finds the key and pays nothing
      // more, while its call still goes on the ledger, unbilled.
      const costMicros = estimateCostMicros(
        settings.embeddingModel,
        result.promptTokens,
        0,
      );
      const billingKey = embeddingBillingKey(
        data.ingestionJobId,
        settings.embeddingModel,
        batch[0].chunkIndex,
      );
      await this.ledger.charge(
        data.organizationId,
        costMicros,
        systemContext(data.organizationId),
        billingKey,
      );

      // RECORD second, awaited. A write that fails fails the batch, and the
      // job's retry writes the row: the charge above is keyed, so the retry
      // pays nothing more, and the call it re-makes is recorded.
      await this.ledger.record({
        organizationId: data.organizationId,
        purpose: AiGenerationPurpose.EMBEDDING,
        modelName: settings.embeddingModel,
        promptTokens: result.promptTokens,
        completionTokens: 0,
        latencyMs: Date.now() - startedAt,
        status: AiGenerationStatus.SUCCESS,
        billingKey,
      });

      const points: ChunkPoint[] = batch.map((chunk, index) => ({
        vectorPointId: randomUUID(),
        vector: result.vectors[index],
        chunkId: chunk.id,
        documentId: data.documentId,
        ...scope,
      }));

      // UPSERT, then write back. Never the reverse: a failed upsert after a
      // successful write-back leaves Postgres claiming vectors that do not
      // exist, and no query anywhere can detect it.
      for (
        let offset = 0;
        offset < points.length;
        offset += QDRANT_UPSERT_BATCH
      ) {
        await this.qdrant.upsertChunks(
          points.slice(offset, offset + QDRANT_UPSERT_BATCH),
        );
      }

      await db.$transaction(
        points.map((point) =>
          db.documentChunk.update({
            where: { id: point.chunkId },
            data: { vectorPointId: point.vectorPointId },
          }),
        ),
      );
    }
  }

  private async complete(
    data: IngestionJobData,
    chunkCount: number,
  ): Promise<void> {
    const db = this.prisma.scoped(systemContext(data.organizationId));
    const [, document] = await db.$transaction([
      db.ingestionJob.update({
        where: { id: data.ingestionJobId },
        data: {
          status: IngestionJobStatus.COMPLETED,
          processedAt: new Date(),
          errorLog: null,
          errorCode: null,
          failedStage: null,
        },
      }),
      db.document.update({
        where: { id: data.documentId },
        data: { status: DocumentStatus.INDEXED },
        // The uploader, the title and the SCOPE. Taken from the
        // row this write already returns rather than fetched afterwards: the
        // relay decides which rooms the announcement reaches, and a
        // department-scoped document announced tenant-wide would disclose its
        // existence and title to exactly the people the department boundary
        // excludes. Carrying it on the event means there is no code path where
        // the lookup failed and the fan-out happened anyway.
        include: { departmentLinks: { select: { departmentId: true } } },
      }),
    ]);

    this.events.publish({
      pattern: DOCUMENT_PATTERNS.indexed,
      organizationId: data.organizationId,
      documentId: data.documentId,
      occurredAt: new Date().toISOString(),
      chunkCount,
      uploaderId: document.createdById,
      title: document.title,
      isOrganizationWide: document.isOrganizationWide,
      departmentIds: document.departmentLinks.map((link) => link.departmentId),
    });
  }

  /**
   * Records the failure where a human will find it.
   *
   * `error_log` on the job row rather than only in the service log: the point
   * of RDM Table 20 is that a stuck document is locatable by someone looking at
   * the document, not by someone who knows to grep a container's stdout.
   */
  private async fail(
    data: IngestionJobData,
    error: unknown,
    stage: IngestionStage,
  ): Promise<void> {
    const db = this.prisma.scoped(systemContext(data.organizationId));
    const message = formatErrorMsg(error);
    // Read BEFORE the status writes, and separately from them: the failure
    // event must go out even if the writes below throw, and reading it there
    // would tie the notification to the bookkeeping succeeding.
    const document = await db.document.findUnique({
      where: { id: data.documentId },
      select: { createdById: true, title: true },
    });

    try {
      await db.$transaction(async (tx) => {
        await tx.ingestionJob.update({
          where: { id: data.ingestionJobId },
          data: {
            status: IngestionJobStatus.FAILED,
            errorLog: message,
            errorCode: errorCodeOf(error),
            failedStage: stage,
            processedAt: new Date(),
          },
        });
        // A document with a live version still answers from it, and stays
        // INDEXED; the job says the update failed.
        await setStatusUnlessLive(tx, data.documentId, DocumentStatus.FAILED);
      });
    } catch (writeError) {
      // The original error is what matters and it is already being rethrown by
      // the caller. Swallowing this one keeps a failed status write from
      // replacing the real cause with a Prisma message.
      this.logger.error(
        `Could not record ingestion failure for ${data.documentId}: ${formatErrorMsg(writeError)}`,
      );
    }

    if (!document) {
      // No row, so no uploader, so nobody to tell. Publishing with an empty
      // recipient would put a `user:` room name of `user:` on the wire —
      // reaching nobody at best, and everybody if a future change ever treated
      // an empty id as a wildcard.
      this.logger.error(
        `Ingestion failed for a document that no longer exists: ${data.documentId}`,
      );
      return;
    }

    this.events.publish({
      pattern: DOCUMENT_PATTERNS.ingestionFailed,
      organizationId: data.organizationId,
      documentId: data.documentId,
      occurredAt: new Date().toISOString(),
      reason: message,
      // The uploader is the ONLY recipient. A failure is one
      // person's document not working, not department news.
      uploaderId: document.createdById,
      title: document.title,
    });
  }

  /**
   * One batch, sent again after each rate-limit answer once the provider's
   * wait has passed, up to {@link EMBEDDING_RATE_LIMIT_WAITS} waits for this
   * batch. Per batch, so the bound counts consecutive waits: any batch that
   * succeeds starts the count again. Past the bound, or on any other error, the
   * attempt fails as a `ProviderFailure`.
   *
   * A closing worker cuts the wait short: a rate-limited call isn't billed,
   * so stopping there loses nothing.
   */
  private async embedWaitingOutRateLimits(
    inputs: readonly EmbeddingInput[],
    model: AiModel,
    closing?: AbortSignal,
  ): Promise<EmbeddingResult> {
    for (let waits = 0; ; waits += 1) {
      try {
        return await this.embeddings.embedBatch(inputs, model);
      } catch (cause) {
        if (
          !(cause instanceof RateLimited) ||
          waits >= EMBEDDING_RATE_LIMIT_WAITS
        ) {
          throw new ProviderFailure(cause);
        }
        this.logger.warn(
          `Embedding rate limited; waiting ${cause.waitMs} ms (${waits + 1}/${EMBEDDING_RATE_LIMIT_WAITS})`,
        );
        try {
          await setTimeout(cause.waitMs, undefined, { signal: closing });
        } catch {
          // Only the signal rejects this timer.
          throw new WorkerClosing();
        }
      }
    }
  }

  /**
   * Puts a job whose attempt failed, but will be tried again, back to `QUEUED`
   * with `RETRYING` and the error on it. The document isn't touched: it stays
   * `PROCESSING` (or, with a live version, keeps answering from it), so nobody
   * reads a failure that the retry may undo. The next attempt's first move
   * clears the error.
   *
   * A job canceled meanwhile isn't written; the retry finds it no longer
   * runnable.
   */
  private async waitForRetry(
    data: IngestionJobData,
    error: unknown,
    stage: IngestionStage,
  ): Promise<void> {
    const db = this.prisma.scoped(systemContext(data.organizationId));
    try {
      await db.ingestionJob.updateMany({
        where: {
          id: data.ingestionJobId,
          status: { notIn: [...TERMINAL_INGESTION_STATUSES] },
        },
        data: {
          status: IngestionJobStatus.QUEUED,
          waitingReason: IngestionWaitingReason.RETRYING,
          errorLog: formatErrorMsg(error),
          errorCode: errorCodeOf(error),
          failedStage: stage,
        },
      });
    } catch (writeError) {
      // As in `fail()`: the original error is the one being rethrown.
      this.logger.error(
        `Could not record the retry of ${data.documentId}: ${formatErrorMsg(writeError)}`,
      );
    }
  }

  /**
   * Puts a job stopped by a closing worker back to `QUEUED` as if it had not
   * started yet: no error, no waiting reason. The document keeps its status.
   * A job canceled meanwhile isn't written.
   */
  private async requeueInterrupted(data: IngestionJobData): Promise<void> {
    try {
      await this.prisma
        .scoped(systemContext(data.organizationId))
        .ingestionJob.updateMany({
          where: {
            id: data.ingestionJobId,
            status: { notIn: [...TERMINAL_INGESTION_STATUSES] },
          },
          data: {
            status: IngestionJobStatus.QUEUED,
            waitingReason: null,
            errorLog: null,
            errorCode: null,
            failedStage: null,
          },
        });
    } catch (writeError) {
      // The job is re-queued either way; the next run's first move rewrites it.
      this.logger.error(
        `Could not requeue the interrupted ${data.documentId}: ${formatErrorMsg(writeError)}`,
      );
    }
  }

  /**
   * Moves the job and its document to the phase they represent TOGETHER.
   *
   * One transaction, because the two rows are one fact stated twice and an
   * observer must never catch them disagreeing. Written separately, there is a
   * window where the job says `PARSING` and the document still says `PENDING` —
   * which is the exact state RDM Table 20 exists to make impossible, a document
   * that looks untouched while its job is mid-flight. The window is normally a
   * round-trip wide; on a crash between the two writes it is permanent, and
   * only the reconciliation sweep would ever untangle it.
   *
   * A refusal from {@link setJobStatus} rolls the document write back with it,
   * so a job that is no longer runnable cannot leave a document claiming to be
   * processing.
   *
   * A document with a live version keeps its status: it still answers from
   * that version, and the job alone carries the run's state.
   *
   * @param waitingReason why a job put back to `QUEUED` waits; every other
   *   move clears it.
   */
  private async setPhase(
    organizationId: string,
    ingestionJobId: string,
    jobStatus: IngestionJobStatus,
    documentId: string,
    documentStatus: DocumentStatus,
    waitingReason: IngestionWaitingReason | null = null,
  ): Promise<void> {
    const db = this.prisma.scoped(systemContext(organizationId));
    await db.$transaction(async (tx) => {
      await this.setJobStatus(ingestionJobId, jobStatus, tx, waitingReason);
      await setStatusUnlessLive(tx, documentId, documentStatus);
    });
  }

  /**
   * @param client The scoped client, or a transaction on it. The phases that
   *   move the job alone pass the client: CHUNKING and EMBEDDING leave the
   *   document at PROCESSING throughout.
   * @param waitingReason written with the status, so a job that moves again
   *   (or is put back for another reason) never keeps a stale one.
   *
   * Clears the error a `RETRYING` wait recorded: every move here is the job
   * moving again, and a `COMPLETED` job never carries an earlier attempt's
   * error. `fail()` and `waitForRetry()` write the error themselves.
   */
  private async setJobStatus(
    ingestionJobId: string,
    status: IngestionJobStatus,
    client: ScopedTransaction | ScopedClient,
    waitingReason: IngestionWaitingReason | null = null,
  ): Promise<void> {
    const { count } = await client.ingestionJob.updateMany({
      // `notIn`, not `in RESUMABLE_*`: a FAILED row is what BullMQ retries, and
      // refusing it would make a transient outage permanent. Spread because the
      // constant is `as const`.
      where: {
        id: ingestionJobId,
        status: { notIn: [...TERMINAL_INGESTION_STATUSES] },
      },
      data: {
        status,
        waitingReason,
        errorLog: null,
        errorCode: null,
        failedStage: null,
      },
    });

    if (count === 0) throw new JobNoLongerRunnableError(ingestionJobId);
  }
}

/**
 * The sentence a Knowledge Manager reads under a `PAGES_NOT_INDEXED` flag.
 *
 * **Partitions `missing`, never labels it.** Pages go missing for three reasons
 * and `failedPages` explains only two of them — a page that OCR'd successfully
 * into eight tokens is `ok: true`, never enters that list, and vanishes at the
 * chunker's `MIN_CHUNK_TOKENS`. So a page in `missing` and absent from
 * `failedPages` falls to the third cause by elimination.
 *
 * Partitioning is also what stops ONE `binary_missing` page from relabeling a
 * document whose other gaps have nothing to do with the deployment: each cause
 * speaks only for the pages that are actually its own.
 *
 * @param missing every page number with no surviving chunk.
 * @param parsed the parse result, for `failedPages` and its reasons.
 */
function explainMissingPages(
  missing: number[],
  parsed: ParsedDocument,
): string {
  const reasons = new Map(
    parsed.failedPages.map((page) => [page.pageNumber, page.reason]),
  );

  const unavailable = missing.filter(
    (page) => reasons.get(page) === 'binary_missing',
  );
  const capped = missing.filter((page) => reasons.get(page) === 'page_cap');
  // By elimination, and that sweeps up the three OCR failures that ARE the
  // file's own problem — `timeout`, `engine_error` and `no_text` all mean OCR
  // ran and got nothing usable, which is the same advice as the thin-chunk
  // case. Keyed on the reason rather than on membership of the two arrays
  // above, which would be quadratic in the page count.
  const unreadable = missing.filter((page) => {
    const reason = reasons.get(page);

    return reason !== 'binary_missing' && reason !== 'page_cap';
  });

  const parts: string[] = [];
  if (unavailable.length > 0) {
    parts.push(
      `${summarizePages(unavailable)}: OCR is not available on this ` +
        'deployment, so scanned pages cannot be read — this is a server ' +
        'configuration problem and re-uploading will not change it.',
    );
  }
  if (capped.length > 0) {
    parts.push(
      `${summarizePages(capped)}: this document exceeds the ` +
        `${MAX_OCR_PAGES}-page OCR limit, so pages past it were not read. ` +
        'Split it into smaller documents.',
    );
  }
  if (unreadable.length > 0) {
    parts.push(
      `${summarizePages(unreadable)}: scanned pages are read with OCR and ` +
        'these produced no usable text; if this document is not in English, ' +
        're-upload it specifying its language.',
    );
  }

  return parts.join(' ');
}

/**
 * `[1, 2, 3, 7, 9, 10]` -> `"1-3, 7, 9-10"`.
 *
 * Ranges rather than a list because the common shape is contiguous — a
 * scanned appendix, a fax inserted mid-document — and "pages 40-83 could not be
 * indexed" is a sentence a Knowledge Manager can act on, while forty-four
 * comma-separated numbers is one they will scroll past.
 */
function summarizePages(pages: number[]): string {
  const ranges: string[] = [];
  let start = pages[0];
  let previous = pages[0];

  for (const page of pages.slice(1)) {
    if (page === previous + 1) {
      previous = page;
      continue;
    }

    ranges.push(start === previous ? `${start}` : `${start}-${previous}`);
    start = page;
    previous = page;
  }

  ranges.push(start === previous ? `${start}` : `${start}-${previous}`);

  return ranges.join(', ');
}
