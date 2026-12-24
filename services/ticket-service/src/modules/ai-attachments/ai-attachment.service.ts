import { Injectable, Logger } from '@nestjs/common';
import {
  EXTRACTED_TEXT_MIME_TYPE,
  MAX_AI_ATTACHMENT_BYTES,
  MAX_EXTRACTED_TEXT_PER_MESSAGE,
  isAiEligibleMimeType,
  isParseEligibleMimeType,
} from '@synapsedesk/contracts';
import { formatErrorMsg } from '@synapsedesk/nest-common';
import { AttachmentPart, CallerContext } from '@synapsedesk/grpc-proto';
import type { MessageAttachment } from '../../generated/prisma/client';
import { isDraftRefusal } from '../ai-client/refusal';
import { PrismaService } from '../prisma/prisma.service';
import { StorageReferenceService } from '../storage-client/storage-reference.service';

/**
 * What a model reads in place of a ticket's description once its opening was
 * refused (`openingExcludedFromAiContext`): the text that made the model refuse
 * never leads a later prompt, and the line keeps the model from guessing what
 * the ticket is about. Agents still see the description; only the model's
 * input changes.
 */
export const OPENING_WITHHELD =
  "(The ticket's opening message was withheld from the assistant.)";

/** What was sent, and what was not. */
export type AiAttachments = {
  parts: AttachmentPart[];
  /** File names left out, for telling the user. Never their contents. */
  skipped: string[];
};

/**
 * Whether internal notes count as messages the prompt answers. It must match
 * the transcript: the co-pilot's draft reads them, an answer posted to the
 * thread never does.
 */
export type NoteRule = { includeNotes: boolean };

/**
 * Attachments as model input.
 *
 * **One implementation for three call sites.** `Chat` is the gateway's,
 * co-pilot `Draft` and the `invokeAi` auto-reply are ticket-service's,
 * and all three need the same two decisions made the same way.
 * A copy per caller is three places for the eligibility rule to drift, on a
 * path where drift means either spending tokens on a zip or silently dropping
 * a screenshot.
 *
 * It lives HERE, in the service that owns `message_attachments`, because the
 * expensive half is avoidable only from the row: `mimeType` and
 * `fileSizeBytes` decide eligibility, so an ineligible file is rejected without
 * a download. A caller that fetched first and filtered after would work and
 * would pay for every zip a user ever attached.
 */
@Injectable()
export class AiAttachmentService {
  private readonly logger = new Logger(AiAttachmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageReferenceService,
  ) {}

  /**
   * The parts for one message, filtered then fetched.
   *
   * **Order is the whole design.** Eligibility comes off the row; only what
   * survives it costs a download.
   */
  async forMessage(
    messageId: string,
    context: CallerContext,
  ): Promise<AiAttachments> {
    const rows = await this.prisma.scoped(context).messageAttachment.findMany({
      // **The refusal exclusion reaches the FILES, not only the text** —
      //
      //
      // The three transcript builders drop a refused message's content; without
      // this clause its attachments still arrived. A user sends injection text
      // plus a screenshot, the guard refuses it, the write-back sets the flag —
      // and the next co-pilot draft excludes the sentence and sends the file.
      //
      // **Inverted with respect to risk, which is why it is here rather than
      // only in the selectors below.** The file is the half Layer A cannot read
      // at all and Layer B only classifies, so it is the half the exclusion most
      // needed to cover. Filtered through the relation so a caller that hands
      // in a message id directly — the gateway's `Chat` path — is covered by the
      // same clause as the two rules that select their own.
      where: { messageId, message: { excludedFromAiContext: false } },
      orderBy: { createdAt: 'asc' },
    });

    return this.toParts(rows, context);
  }

  /**
   * The parts for the ticket's opening: the files uploaded with it, which
   * belong to no message.
   *
   * The same refusal rule as a message's, through the ticket: once a prompt
   * built from the opening is refused (`opening_excluded_from_ai_context`),
   * its files never reach a prompt again.
   */
  async forOpening(
    ticketId: string,
    context: CallerContext,
  ): Promise<AiAttachments> {
    const rows = await this.prisma.scoped(context).messageAttachment.findMany({
      where: { ticketId, ticket: { openingExcludedFromAiContext: false } },
      orderBy: { createdAt: 'asc' },
    });

    return this.toParts(rows, context);
  }

  /**
   * Rows into parts, filtered then fetched: eligibility comes off the row, and
   * only what survives it costs a download.
   */
  private async toParts(
    rows: MessageAttachment[],
    context: CallerContext,
  ): Promise<AiAttachments> {
    if (rows.length === 0) return { parts: [], skipped: [] };

    const parts: AttachmentPart[] = [];
    const skipped: string[] = [];
    let budget = MAX_AI_ATTACHMENT_BYTES;
    // **The per-message TEXT budget, and this is the only place it can live.**
    // Extraction sees one attachment at a time — `confirmAttachment` is one
    // call per file — so nothing at confirm knows what the siblings spent.
    // Spent down exactly like `budget` above, which is the precedent for WHERE
    // as much as for what.
    let textBudget = MAX_EXTRACTED_TEXT_PER_MESSAGE;

    for (const row of rows) {
      const size = Number(row.fileSizeBytes);

      // **Keyed on PARSE-eligibility, not on the absence of AI-eligibility.**
      // This used to read `if (!this.isEligible(...))`, which was the rule
      // stated as its own complement and happened to be equivalent only because
      // the two lists are disjoint. Nothing enforces that disjointness beyond
      // one assertion in `mime.spec.ts`, and the complement form resolved an
      // overlap the WRONG way: a type in both lists took the bytes path while
      // its extracted markdown sat unread.
      //
      // Asked directly, an overlap resolves toward the text — which is the safe
      // direction, because the text is the thing the model can actually read.
      if (this.isParseEligible(row.mimeType)) {
        // **The extracted-text branch.** A `.docx` used to end here
        // unconditionally: storable, downloadable, and unreadable to the model
        // because nothing turned it into text. Extraction runs at confirm now,
        // so the bytes are no longer the only thing on offer.
        //
        // Note what does NOT happen: no download. The text is a Postgres value,
        // so a parse-eligible attachment stops touching storage on every AI
        // turn — the "object is missing from Firebase" failure disappears for
        // these rather than being handled.
        const text = row.extractedText;

        if (text) {
          if (text.length > textBudget) {
            // Skip and keep going, exactly like the byte budget: a later small
            // attachment should not lose its place because an earlier large one
            // filled the message.
            skipped.push(row.fileName);
            continue;
          }

          parts.push({
            // A TEXT mime type, and the bytes are the markdown. What must not
            // happen is concatenation into the message content: that would put
            // file contents where the injection classifier reads USER-TYPED
            // text, losing the distinction `ATTACHMENT_NOTE` exists to draw.
            mimeType: EXTRACTED_TEXT_MIME_TYPE,
            data: Buffer.from(text, 'utf8'),
            fileName: row.fileName,
          });
          textBudget -= text.length;
          continue;
        }

        // `null` (nothing was attempted, or the parser failed) and `''` (it ran
        // and the file had no text) both land here, and both are honestly a
        // skip: there is nothing to send. The DIFFERENCE between them is for
        // whoever debugs it, which is why the column is nullable.
        skipped.push(row.fileName);
        continue;
      }

      if (!this.isEligible(row.mimeType)) {
        // Neither parse-eligible nor AI-eligible: storable, downloadable, and
        // nothing here can turn it into something the model reads. A zip, a
        // `.doc`. Reported by name rather than dropped.
        skipped.push(row.fileName);
        continue;
      }

      if (size > budget) {
        // **Skip this one and keep going**, rather than stopping. All-or-nothing
        // would drop a good screenshot because a large PDF happened to come
        // first, and a partial answer about what fitted is worth more than a
        // question answered blind.
        skipped.push(row.fileName);
        continue;
      }

      try {
        const data = await this.storage.downloadObject(row.fileUrl, context);
        parts.push({
          mimeType: row.mimeType,
          data,
          // The NAME travels, never the contents — it labels the boundary block
          // and appears in logs, both of which an operator reads.
          fileName: row.fileName,
        });
        budget -= size;
      } catch (error) {
        // A missing object must not fail the question. The user asked
        // something; answering it without one file beats answering nothing,
        // and the skip is reported either way.
        this.logger.warn(
          `Attachment ${row.id} could not be read: ${formatErrorMsg(error)}`,
        );
        skipped.push(row.fileName);
      }
    }

    return { parts, skipped };
  }

  /**
   * The parts for the last USER message on a ticket — both `Draft` paths.
   *
   * An agent asking for a suggested reply is replying to what the customer last
   * sent, and with inbound email that message can have arrived by email from
   * someone who never authenticated. That makes this the highest-trust position
   * an untrusted file reaches in this system, which is why the guard covers it.
   *
   *
   * AI messages are skipped rather than the newest row taken: the last message
   * on a busy ticket is often the assistant's own reply, which has no
   * attachments and would return empty for a customer screenshot one row above.
   */
  async forLastUserMessage(
    ticketId: string,
    context: CallerContext,
    { includeNotes }: NoteRule,
  ): Promise<AiAttachments> {
    // **Excluding refused ones**, which is what makes this differ from
    // `lastUserMessageId` below. A refused turn is not in the transcript this
    // draft is built from, so its files must not be either — and falling back
    // to the previous message means the attachments and the text the model sees
    // describe the same exchange.
    const messageId = await this.newestUserMessageId(
      ticketId,
      { excludingRefused: true, includeNotes },
      context,
    );
    // **No user message left: the opening's files.** That is the first
    // answer's case (`AnswerOpening` runs before any message exists), and a
    // thread whose every user message was refused: the description still leads
    // the transcript, so its files describe the same exchange.
    if (!messageId) return this.forOpening(ticketId, context);

    return this.forMessage(messageId, context);
  }

  /**
   * The parts for the ticket's EARLIEST message — `Classify`.
   *
   * The third of three selection rules: `Chat` sends the current message's
   * attachments, `Draft` the last user message's, and this one the first —
   * because `title` and `description` describe how the ticket opened, and
   * classify never reads anything later.
   *
   * **Nothing carries terms forward to this surface.** Classify reads neither
   * the replies nor the conversation, so a ticket whose body says "see
   * attached" routes on those two words unless the file is here.
   *
   * **The opening's files come first**: an emailed or asked ticket carries
   * its files on the ticket itself (`createTicket` writes no message), so a
   * ticket that opened with a screenshot is classified with it. Only a ticket
   * that opened without files falls back to its earliest message.
   *
   * User messages only, like `forLastUserMessage`: an assistant reply carries
   * no attachments.
   *
   * See `docs/decisions/0030-refused-turns-exclude-their-attachments.md`.
   */
  async forEarliestMessage(
    ticketId: string,
    context: CallerContext,
  ): Promise<AiAttachments> {
    const message = await this.prisma.scoped(context).ticketMessage.findFirst({
      // **No exclusion clause, and it is NOT an oversight** — the refused
      // opening message is still the opening message.
      //
      // `forLastUserMessage` skips refused rows and falls back to the previous
      // one, because a draft's attachments should describe the same exchange
      // its transcript shows. This rule cannot borrow that: it selects the
      // EARLIEST message precisely because `title` and `description` describe
      // how the ticket opened, and a later message's files are not what they
      // describe. Falling back would answer a different question.
      //
      // So a refused opening message yields NOTHING rather than something
      // else — `forMessage` drops its files through the relation clause — and
      // a ticket that opened with an injection routes on its text alone, which
      // is where it started.
      where: { ticketId, isAiGenerated: false },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });

    // **The opening's files first, when it has any**: they are what `title`
    // and `description` were written with. A refused opening yields NOTHING
    // (`forOpening`), not the earliest message's files, for the reason the
    // clause above gives: a later file is not what the opening describes.
    const openingFiles = await this.prisma
      .scoped(context)
      .messageAttachment.count({
        where: { ticketId },
      });
    if (openingFiles > 0) return this.forOpening(ticketId, context);

    if (!message) return { parts: [], skipped: [] };

    return this.forMessage(message.id, context);
  }

  /**
   * Keeps a refused prompt out of the thread's later ones; every other failure
   * is left alone. Never throws: the caller answers with the refusal itself.
   *
   * @param rule the one the refused prompt was built with.
   */
  async excludeRefused(
    ticketId: string,
    error: unknown,
    context: CallerContext,
    rule: NoteRule,
  ): Promise<void> {
    // A timeout, an outage or a cap says nothing about the message: excluding
    // on those would shrink the thread each time the provider had a bad minute.
    if (!isDraftRefusal(error)) return;

    try {
      await this.markRefused(ticketId, context, rule);
    } catch (writeError) {
      this.logger.error(
        `Could not exclude a refused message from AI context: ${formatErrorMsg(writeError)}`,
      );
    }
  }

  /**
   * Keeps what a refused prompt was replying to out of every later prompt:
   * the last user message, or, with none (the first answer, or a thread with
   * no message yet), the ticket's opening files.
   *
   * The opening's DESCRIPTION still leads the transcript: only its files are
   * excluded here.
   */
  private async markRefused(
    ticketId: string,
    context: CallerContext,
    rule: NoteRule,
  ): Promise<void> {
    const messageId = await this.lastUserMessageId(ticketId, context, rule);
    if (messageId) {
      await this.prisma.scoped(context).ticketMessage.update({
        where: { id: messageId },
        data: { excludedFromAiContext: true },
      });
      return;
    }

    await this.prisma.scoped(context).ticket.update({
      where: { id: ticketId },
      data: { openingExcludedFromAiContext: true },
    });
  }

  /**
   * The id of the message a draft is replying to.
   *
   * Public because the refusal write-back needs the same row this class already
   * resolves: when rag-service refuses a draft, what was refused is this
   * message, and it is the one that must not reach a later prompt. Two
   * definitions of "the last user message" would eventually disagree, and the
   * disagreement would be a refused question quietly staying in context.
   */
  async lastUserMessageId(
    ticketId: string,
    context: CallerContext,
    { includeNotes }: NoteRule,
  ): Promise<string | null> {
    // **Includes refused ones, deliberately** — the opposite of what
    // `forLastUserMessage` wants, which is why the two ask separately rather
    // than sharing a call.
    //
    // This resolves the message a refusal is about to be written back TO.
    // Skipping already-excluded rows would be wrong on a retry: the row it
    // wants is precisely the one a previous attempt already flagged.
    return this.newestUserMessageId(
      ticketId,
      { excludingRefused: false, includeNotes },
      context,
    );
  }

  /**
   * The newest message a human wrote — with or without the refused ones.
   *
   * **One query, two questions, and the flag says which.** *"What is the draft
   * replying to"* and *"what was just refused"* are different questions about
   * the same table, and answering both from one unparameterized method is how
   * the refusal write-back and the attachment selector would silently agree to
   * be wrong in opposite directions.
   */
  private async newestUserMessageId(
    ticketId: string,
    {
      excludingRefused,
      includeNotes,
    }: NoteRule & { excludingRefused: boolean },
    context: CallerContext,
  ): Promise<string | null> {
    const message = await this.prisma.scoped(context).ticketMessage.findFirst({
      where: {
        ticketId,
        isAiGenerated: false,
        ...(excludingRefused ? { excludedFromAiContext: false } : {}),
        ...(includeNotes ? {} : { isInternalNote: false }),
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });

    return message?.id ?? null;
  }

  private isEligible(mimeType: string): boolean {
    return isAiEligibleMimeType(mimeType);
  }

  /** Whether confirm would have extracted text for this type. */
  private isParseEligible(mimeType: string): boolean {
    return isParseEligibleMimeType(mimeType);
  }
}
