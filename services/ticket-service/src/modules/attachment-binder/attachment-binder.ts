import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  CONFIRMED_ATTACHMENT_GRACE_MS,
  isParseEligibleMimeType,
  systemContext,
} from '@synapsedesk/contracts';
import type { CallerContext } from '@synapsedesk/contracts';
import { isUniqueConstraintViolation } from '@synapsedesk/core';
import type { NewAttachment } from '@synapsedesk/grpc-proto';
import {
  formatErrorMsg,
  requireActor,
  requireTenant,
  storageClientError,
} from '@synapsedesk/nest-common';
import { AttachmentExtractorClient } from '../ai-client/attachment-extractor.client';
import { StorageReferenceService } from '../storage-client/storage-reference.service';
import {
  PrismaService,
  type ScopedTransaction,
} from '../prisma/prisma.service';

/** A confirmed file, ready to be written on a message or a ticket's opening. */
export type ConfirmedAttachment = {
  fileName: string;
  fileUrl: string;
  fileSizeBytes: bigint;
  mimeType: string;
  extractedText: string | null;
};

/**
 * Binds uploaded files: confirms each path with storage-service and extracts
 * what the model can read. One place for both writes that take files, a
 * message (`CreateMessage`) and a ticket's opening (`CreateTicket`), so the
 * two can't disagree about what a confirmed file is.
 */
@Injectable()
export class AttachmentBinder {
  private readonly logger = new Logger(AttachmentBinder.name);

  constructor(
    private readonly storage: StorageReferenceService,
    private readonly extractor: AttachmentExtractorClient,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Confirms one upload as soon as it finishes, before any write holds it,
   * and keeps it as a `ConfirmedAttachment` row for a write to bind.
   *
   * Every storage check and the move out of `pending/` happen here, while the
   * person is still writing. Asked again for the same upload (its answer
   * lost), it answers the same file rather than failing on the consumed
   * pending record.
   *
   * @throws RpcException what storage-service's confirm throws: a path that
   *   isn't the caller's, an upload that never landed, a file that isn't what
   *   it claimed. The client shows it on the file at once.
   */
  async confirmUpload(
    objectPath: string,
    context: CallerContext,
  ): Promise<{ objectPath: string; sizeBytes: number; contentType: string }> {
    const organizationId = requireTenant(context);
    const actorId = requireActor(context);
    const db = this.prisma.scoped(context);
    const answer = (row: {
      objectPath: string;
      fileSizeBytes: bigint;
      mimeType: string;
    }) => ({
      objectPath: row.objectPath,
      sizeBytes: Number(row.fileSizeBytes),
      contentType: row.mimeType,
    });

    // A row the sweep has claimed is never answered: its object is going.
    const held = await db.confirmedAttachment.findFirst({
      where: { uploadPath: objectPath, actorId, sweptAt: null },
    });
    if (held) return answer(held);

    // Storage's refusal keeps its status (a type mismatch is INVALID_ARGUMENT,
    // an upload not the caller's NOT_FOUND); rethrown raw it would reach the
    // client as UNKNOWN, a 500.
    let object: Awaited<ReturnType<StorageReferenceService['confirmUpload']>>;
    try {
      object = await this.storage.confirmUpload(objectPath, context);
    } catch (error) {
      throw storageClientError(error);
    }
    const data = {
      organizationId,
      actorId,
      uploadPath: objectPath,
      objectPath: object.objectPath,
      fileSizeBytes: BigInt(object.sizeBytes),
      mimeType: object.contentType,
      extractedText: await this.extractIfParseable(
        object.objectPath,
        object.contentType,
        context,
      ),
    };
    try {
      return answer(await db.confirmedAttachment.create({ data }));
    } catch (error) {
      // The same upload confirmed twice at once: the other one's row.
      if (!isUniqueConstraintViolation(error)) throw error;
      return answer(
        await db.confirmedAttachment.findFirstOrThrow({
          where: { uploadPath: objectPath, actorId },
        }),
      );
    }
  }

  /**
   * Confirms every uploaded path, and reports the ones that did not.
   *
   * **All at once**, not one after another: each confirm is several round
   * trips from storage-service to the bucket, a few seconds on a real one, and
   * in sequence three photos outlived the caller's deadline. Each file's
   * failure is still its own (named in `skippedAttachments`), the count is
   * capped at the tenant's per-message limit, and the result keeps the
   * request's order. Every name is checked before any confirm starts, so a bad
   * one refuses the write with no upload consumed.
   *
   * **A file confirmed at upload is only bound:** its row is read, no storage
   * call is made, and `confirmedIds` names the rows the write must consume
   * ({@link consumeConfirmed}) inside its own transaction. A `pending/` path
   * (inbound mail, a client that doesn't confirm at upload) is confirmed here,
   * as before.
   */
  async confirmNewAttachments(
    attachments: NewAttachment[],
    context: CallerContext,
  ): Promise<{
    confirmed: ConfirmedAttachment[];
    skippedAttachments: string[];
    confirmedIds: string[];
  }> {
    const fileNames = attachments.map((attachment) =>
      requireFileName(attachment.fileName),
    );
    // Files the caller confirmed at upload, by the path the confirm gave.
    const early = new Map(
      (
        await this.prisma.scoped(context).confirmedAttachment.findMany({
          where: {
            objectPath: { in: attachments.map((file) => file.objectPath) },
            actorId: requireActor(context),
            sweptAt: null,
          },
        })
      ).map((row) => [row.objectPath, row]),
    );
    const rows = await Promise.all(
      attachments.map(
        async (attachment, index): Promise<ConfirmedAttachment | null> => {
          const fileName = fileNames[index];
          const bound = early.get(attachment.objectPath);
          if (bound) {
            return {
              fileName,
              fileUrl: bound.objectPath,
              fileSizeBytes: bound.fileSizeBytes,
              mimeType: bound.mimeType,
              extractedText: bound.extractedText,
            };
          }
          try {
            const object = await this.storage.confirmUpload(
              attachment.objectPath,
              context,
            );

            return {
              fileName,
              // An object PATH, never a URL — the same rule `confirmAttachment`
              // follows, so a read resolves a fresh signed URL rather than trusting
              // one stored months ago.
              //
              // **`object.objectPath`, not `attachment.objectPath`**
              // The caller presigned into `pending/` and the object has
              // just moved out of it; storing what the client sent would record the
              // one path a lifecycle sweep is entitled to delete.
              fileUrl: object.objectPath,
              // Read back from the OBJECT, never from what the client declared.
              // Moving the confirm did not move that: a row built from the caller's
              // claims would record whatever they felt like claiming.
              fileSizeBytes: BigInt(object.sizeBytes),
              mimeType: object.contentType,
              // **The single extraction hook, and it has to be this one.** Both
              // attachment routes reach here — a client confirming its own upload,
              // and `createMessage` writing a message that arrived with files
              // already in storage. That second one is the path inbound email's
              // attachments take: objects already in storage arrive as paths, and
              // this is where they are confirmed.
              //
              // Hooking `confirmAttachment` alone would have left every emailed
              // office attachment unextracted, permanently and silently — on the
              // surface `injection.py` calls the highest-trust position an
              // untrusted file reaches in this system, because nobody sending it
              // ever authenticated.
              //
              // `object.contentType` for the same reason the column above uses it.
              extractedText: await this.extractIfParseable(
                object.objectPath,
                object.contentType,
                context,
              ),
            };
          } catch (error) {
            // **Named, not thrown.** An expired presign, a forged path and an
            // already-confirmed one are indistinguishable by design, so there is no
            // message this could produce that is both honest and useful — and the
            // typed message must survive either way.
            this.logger.warn(
              `Attachment could not be confirmed: ${formatErrorMsg(error)}`,
            );
            return null;
          }
        },
      ),
    );

    const confirmed: ConfirmedAttachment[] = [];
    const skippedAttachments: string[] = [];
    rows.forEach((row, index) =>
      row ? confirmed.push(row) : skippedAttachments.push(fileNames[index]),
    );
    const confirmedIds = [...early.values()].map((row) => row.id);
    return { confirmed, skippedAttachments, confirmedIds };
  }

  /**
   * The markdown for a parse-eligible attachment, or `null` for everything else.
   *
   * **Three outcomes, and the column holds all three.** `null` when nothing was
   * attempted — a `.png`, a `.doc`, a type with no parser — or when the attempt
   * failed. `''` when a parser ran and the file genuinely had no text. Text
   * when it worked. The feed path treats the first two identically and the
   * DIFFERENCE is for whoever debugs it later, which is why a `String[]` would
   * not do: Prisma scalar lists cannot be null.
   *
   * **Never throws**, because every caller is inside a confirm. `AttachmentExtractorClient`
   * already swallows its own failures; the eligibility check here is what stops
   * a `.png` costing a pointless round trip to ingestion-service.
   *
   * @param objectPath the CONFIRMED path, after the object left `pending/`.
   * @param mimeType read back from the object, never client-declared.
   */
  async extractIfParseable(
    objectPath: string,
    mimeType: string,
    context: CallerContext,
  ): Promise<string | null> {
    if (!isParseEligibleMimeType(mimeType)) {
      return null;
    }

    return this.extractor.extract(objectPath, mimeType, context);
  }
}

/** A file name a row can store: trimmed, at most 255 characters. */
export function requireFileName(fileName: string): string {
  const trimmed = fileName?.trim() ?? '';
  if (!trimmed) {
    throw new RpcException({
      code: status.INVALID_ARGUMENT,
      message: 'A file name is required',
    });
  }

  return trimmed.slice(0, 255);
}

/**
 * Consumes the confirmed-at-upload rows a write binds, inside that write's
 * transaction: a file joins exactly one write. Fewer rows than asked means
 * another write took one first (or the sweep did), and this one rolls back.
 *
 * @example await consumeConfirmed(tx, confirmedIds);
 */
export async function consumeConfirmed(
  tx: ScopedTransaction,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const { count } = await tx.confirmedAttachment.deleteMany({
    where: { id: { in: [...ids] }, sweptAt: null },
  });
  if (count !== ids.length) {
    throw new RpcException({
      code: status.FAILED_PRECONDITION,
      message: 'A file was already sent with another message',
    });
  }
}

/**
 * Deletes files confirmed at upload and never sent within
 * {@link CONFIRMED_ATTACHMENT_GRACE_MS}, and forgets each only once storage
 * says its object is gone.
 *
 * 1. **Claim** the old rows (`swept_at`, on the database's clock). A claimed
 *    row can't be bound: a write racing this one rolls back instead.
 * 2. **Delete** every claimed row's object through storage-service's
 *    `DeleteObjects`, one call per organization, and wait for the answer.
 * 3. **Forget** the rows whose objects are gone. A failed delete (or a call
 *    that failed outright) keeps its rows claimed, and the next run retries.
 *
 * Synchronous on purpose: storage's `objectSuperseded` event is core NATS,
 * fire-and-forget, and a lost one would leak an object whose only record was
 * this row.
 *
 * @returns how many were deleted, and how many are still waiting for a retry
 */
export async function sweepConfirmed(
  db: ReturnType<PrismaService['unscoped']>,
  storage: StorageReferenceService,
  logger: Pick<Logger, 'error'>,
): Promise<{ deleted: number; waiting: number }> {
  await db.$executeRaw`
    UPDATE confirmed_attachments SET swept_at = now()
     WHERE swept_at IS NULL
       AND confirmed_at <
           now() - ${CONFIRMED_ATTACHMENT_GRACE_MS} * interval '1 millisecond'`;
  const claimed = await db.confirmedAttachment.findMany({
    where: { sweptAt: { not: null } },
    select: { id: true, organizationId: true, objectPath: true },
  });

  const byOrganization = new Map<string, typeof claimed>();
  for (const row of claimed) {
    byOrganization.set(row.organizationId, [
      ...(byOrganization.get(row.organizationId) ?? []),
      row,
    ]);
  }
  const gone: string[] = [];
  for (const [organizationId, rows] of byOrganization) {
    try {
      const deleted = await storage.deleteObjects(
        rows.map((row) => row.objectPath),
        systemContext(organizationId),
      );
      gone.push(
        ...rows
          .filter((row) => deleted.has(row.objectPath))
          .map((row) => row.id),
      );
    } catch (error) {
      logger.error(
        `Unsent files of ${organizationId} not deleted, kept for the next run: ${formatErrorMsg(error)}`,
      );
    }
  }
  if (gone.length > 0) {
    await db.confirmedAttachment.deleteMany({ where: { id: { in: gone } } });
  }
  return { deleted: gone.length, waiting: claimed.length - gone.length };
}
