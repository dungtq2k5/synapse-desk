import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import {
  AnswerMessageRequest,
  AnswerMessageResponse,
  AnswerOpeningRequest,
  AnswerOpeningResponse,
  AppendAiMessageRequest,
  AttachmentResponse,
  CallerContext,
  ConfirmAttachmentRequest,
  CreateMessageRequest,
  CreateMessageResponse,
  ExcludeFromAiContextRequest,
  DeleteAttachmentRequest,
  DeleteAttachmentResponse,
  DownloadAttachmentRequest,
  DownloadAttachmentResponse,
  emptyPage,
  IngestAttachmentRequest,
  IngestAttachmentResponse,
  ConversationTurn,
  GetAiTranscriptRequest,
  GetAiTranscriptResponse,
  ListAttachmentsRequest,
  ListAttachmentsResponse,
  ListMessagesRequest,
  ListMessagesResponse,
  MessageResponse,
  PresignAttachmentResponse,
  RedactMessageRequest,
  RedactMessageResponse,
  StopAnswerRequest,
  StopAnswerResponse,
  toPageMeta,
  toPrismaPage,
  toSearchFilter,
  toProtoTimestamp,
  UpdateMessageRequest,
  UploadAttachmentRequest,
  fromProtoMessageAnswerStatus,
} from '@synapsedesk/grpc-proto';
import {
  MAX_MESSAGE_CONTENT_LENGTH,
  REDACTED_MESSAGE_PLACEHOLDER,
  TICKET_MESSAGE_SORTABLE_FIELDS,
  TICKET_PATTERNS,
  SupersededReason,
  ticketMessageGroupKey,
  TicketStatus,
  AT_CAP_REASON,
  AI_TRANSCRIPT_TURNS,
  systemContext,
  type TicketMessageCreatedEvent,
  transcriptRole,
} from '@synapsedesk/contracts';
import { isUniqueConstraintViolation, exceedsLimit } from '@synapsedesk/core';
import {
  formatErrorMsg,
  requireActor,
  storageClientError,
  inBackground,
} from '@synapsedesk/nest-common';
import { editWindowEnd } from '../../common/utils/edit-window';
import {
  PrismaService,
  type ScopedTransaction,
} from '../prisma/prisma.service';
import {
  claimLost,
  findLost,
  HANDOVER_BATCH,
  lockWaiting,
} from './lost-answers';
import {
  AiAttachmentService,
  OPENING_WITHHELD,
} from '../ai-attachments/ai-attachment.service';
import { isAtCap, isDraftRefusal } from '../ai-client/refusal';
import {
  recordInboundEmail,
  refuseRedelivery,
  withInboundDedup,
} from '../tickets/inbound-dedup';
import { TicketEventPublisher } from '../events/ticket-event.publisher';
import { TicketAccessService } from '../ticket-access/ticket-access.service';
import { TicketsService } from '../tickets/tickets.service';
import { assertKnownStatus } from '../../common/utils/ticket-state';
import { RagClientService } from '../ai-client/rag-client.service';
import { LedgerClientService } from '../ai-client/ledger-client.service';
import {
  AttachmentBinder,
  requireFileName,
} from '../attachment-binder/attachment-binder';
import { AuthReferenceService } from '../auth-client/auth-reference.service';
import { StorageReferenceService } from '../storage-client/storage-reference.service';
import {
  MessageAttachment,
  Prisma,
  Ticket,
  TicketMessage,
} from '../../generated/prisma/client';
import {
  MessageWithAttachments,
  toAttachmentResponse,
  toMessageResponse,
  toStoredCitations,
} from './message.mapper';
import { consumeConfirmed } from '../attachment-binder/attachment-binder';

/** What the thread says when the assistant couldn't answer a question. */
export const HAND_OVER =
  'The assistant couldn’t answer this just now. A person from the support team will reply here.';
/** The escalation's recorded reason, beside it. */
export const HAND_OVER_REASON =
  'Escalated automatically: the assistant could not answer';

/** A message plus the tenant of the ticket it hangs off. */
type LoadedMessage = TicketMessage & { organizationId: string };

/**
 * The ticket fields a `message_created` event needs.
 *
 * A structural type rather than the Prisma model, so the AI-reply path can pass
 * the same object it already loaded without a second read — and so adding a
 * column to `tickets` does not silently widen what this depends on.
 */
type NotifiableTicket = {
  id: string;
  organizationId: string;
  ticketNumber: bigint | number;
  authorId: string;
  currentAssigneeId: string | null;
};

/**
 * `editableUntil` for an edit with no window (a moderator's, on an internal
 * note): the end of time, so a client's "Edit while it's ahead" holds.
 */
export const NO_EDIT_DEADLINE = new Date('9999-12-31T23:59:59.999Z');

/**
 * The ticket thread.
 *
 * Two rules carry most of the weight here, and both are about what a reader
 * must NOT be able to observe:
 *
 *   - internal notes are removed in the `WHERE` clause, never after the fetch
 *   - a redacted message keeps its row and loses its content
 *
 * The first is a security property, the second an audit one, and both are
 * easier to get subtly wrong than to get right — see the comments at each.
 */
@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  private readonly editWindowMinutes: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: TicketEventPublisher,
    private readonly tickets: TicketsService,
    private readonly access: TicketAccessService,
    private readonly rag: RagClientService,
    private readonly aiAttachments: AiAttachmentService,
    private readonly ledger: LedgerClientService,
    private readonly binder: AttachmentBinder,
    private readonly authReference: AuthReferenceService,
    private readonly storage: StorageReferenceService,
    private readonly configService: ConfigService,
  ) {
    this.editWindowMinutes = this.configService.getOrThrow<number>(
      'MESSAGE_EDIT_WINDOW_MINUTES',
    );
  }

  /**
   * Answers a conversation's opening question: its description, which no
   * message carries.
   *
   * **Acknowledged at once**, and answered after: the answer lands as an AI
   * message, announced like any message, or at the AI budget cap the ticket
   * escalates. A failure is logged, as on every AI reply path.
   *
   * **Claimed once.** A retry (an answer lost on the create, a second tab)
   * finds `opening_answer_requested_at` already set and starts nothing, so a
   * question is never answered twice, even while the first answer generates.
   *
   * @throws RpcException PERMISSION_DENIED when the caller isn't the author.
   * @throws RpcException FAILED_PRECONDITION once the answer was asked for, or
   *   the thread has a message: the opening is answered once, not on demand.
   */
  async answerOpening(
    request: AnswerOpeningRequest,
    context: CallerContext,
  ): Promise<AnswerOpeningResponse> {
    const ticket = await this.tickets.load(request.ticketId, context);
    if (ticket.authorId !== requireActor(context)) {
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message: 'Only the person who asked can have the question answered',
      });
    }
    const messages = await this.prisma.scoped(context).ticketMessage.count({
      where: { ticketId: ticket.id },
    });
    // The claim, in one conditional update: of two asking at once, exactly
    // one sets it. A thread with a message predates the claim, or has moved
    // on, and is never answered from its opening again either way.
    const claimed =
      messages === 0 &&
      (
        await this.prisma.scoped(context).ticket.updateMany({
          where: { id: ticket.id, openingAnswerRequestedAt: null },
          data: { openingAnswerRequestedAt: new Date() },
        })
      ).count === 1;
    if (!claimed) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: 'This conversation is already under way',
      });
    }

    // Not awaited: the caller has a conversation to open. The handler
    // catches everything it can throw, and leaves an outcome in the thread
    // whatever happens: the answer, the cap's escalation, or a hand-over.
    inBackground(this.tryAppendAiReply(ticket, context));
    return {};
  }

  // ------------------------------------------------------------------------- Read

  async listMessages(
    request: ListMessagesRequest,
    context: CallerContext,
  ): Promise<ListMessagesResponse> {
    const ticket = await this.tickets.loadForReading(request.ticketId, context);
    const page = request.page ?? emptyPage();
    const { skip, take, orderBy } = toPrismaPage(
      page,
      TICKET_MESSAGE_SORTABLE_FIELDS,
    );

    // `?searchTerm=` was on this DTO and honored by nobody — an agent
    // narrowing a long thread got the whole thread back and read it as "no
    // other matches" (known-gaps #6). `content` is the column, and
    // `toSearchFilter` returns `undefined` for blank input so an unfiltered
    // list stays index-friendly.
    const search = toSearchFilter(page.searchTerm);

    const where: Prisma.TicketMessageWhereInput = {
      ticketId: ticket.id,
      ...this.access.internalNoteScope(context),
      ...(search ? { content: search } : {}),
    };

    const [items, totalItems] = await Promise.all([
      this.prisma.scoped(context).ticketMessage.findMany({
        where,
        orderBy,
        skip,
        take,
        include: { attachments: true },
      }),
      // The SAME `where`. A count computed without the note filter would tell a
      // non-agent exactly how many notes they cannot see — the leak the filter
      // exists to prevent, reintroduced through the pagination meta.
      this.prisma.scoped(context).ticketMessage.count({ where }),
    ]);

    return {
      items: items.map((item) => this.respond(item, context)),
      meta: toPageMeta(page, totalItems, items.length),
    };
  }

  // ------------------------------------------------------------------------- Write

  /**
   * Post a message, and optionally ask the assistant to answer it.
   *
   * With `invokeAi` the answer is a second message, written after this returns
   * and announced like any other. One that fails is logged and the question goes
   * to a person; the caller's own message is kept either way.
   *
   * **Attachments are bound HERE, in the same call**. Presign and
   * confirm both took a `messageId`, so an attachment row could only be written
   * after its message existed, while `invokeAi` fires during this very call:
   * a first-turn screenshot was stored a moment after the answer that needed
   * it. Binding at create leaves no ordering for a client to get wrong.
   *
   * **A failed confirm skips that file and keeps the message**. The
   * presign record lives 600 seconds, and a user writing a careful ticket
   * around a screenshot takes longer than that often enough. `confirmUpload`
   * deliberately cannot tell an expired record from a forged path, so the only
   * outcome that serves both is a named skip — and failing the create would
   * contradict the rule the `invokeAi` split above already set.
   */
  async createMessage(
    request: CreateMessageRequest,
    context: CallerContext,
  ): Promise<CreateMessageResponse> {
    const ticket = await this.tickets.load(request.ticketId, context);
    const senderId = requireActor(context);
    const content = this.requireContent(request.content);

    this.assertMayPost(ticket, senderId);

    if (request.isInternalNote && !this.canSeeInternalNotes(context)) {
      // Writing a note you could not then read would produce a message
      // invisible to its own author.
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message: 'Internal notes require agent access to this workspace',
      });
    }

    // **Idempotency, for the WebSocket path**.
    //
    // A socket that reconnects holding an unacked message re-emits it, which is
    // correct client behavior and double-posts. Returning the ORIGINAL rather
    // than an error is deliberate: the client's intent was satisfied, and an
    // error would make it retry again.
    //
    // Checked before the insert AND enforced by `ticket_messages_client_key`,
    // because this read and the write below are two statements — two concurrent
    // re-emits both read "not seen" and both insert. The index is what makes one
    // of them lose; the catch below turns that loss into the same answer.
    if (request.clientMessageId) {
      const existing = await this.findByClientMessageId(
        ticket.id,
        request.clientMessageId,
        context,
      );
      // No skipped list on a duplicate: the original write already reported
      // its own, and re-confirming here would fail every path a second time —
      // `confirmUpload` collapses "already confirmed once" into the same
      // NOT_FOUND as an expiry, so a re-emit would report every attachment as
      // skipped for a message that has them.
      if (existing) {
        // Its answer is streamed again, so it is waited for again.
        if (request.answerStreams) {
          await this.markAsked(existing.id, context);
        }
        return {
          message: this.respond(existing, context),
          skippedAttachments: [],
          alreadyStored: true,
        };
      }
    }

    // A redelivered mail is refused before its files are confirmed, so they
    // stay under `pending/` rather than moving out to be orphaned.
    await refuseRedelivery(
      this.prisma.scoped(context),
      ticket.organizationId,
      request.inboundMessageId,
    );

    // `min(platform, tenant)`, resolved once for this message. The constant
    // alone was the cap until a tenant could narrow it; `MAX_ATTACHMENTS_PER_MESSAGE`
    // is still the ceiling this can never exceed.
    const limits = await this.authReference.getAttachmentLimits(context);

    if (exceedsLimit(request.attachments.length, limits.maxPerMessage)) {
      // The per-message cap, enforced where the count is now known. Presign
      // used to carry it, and cannot any more: without a message there is
      // nothing to count against.
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: `A message can carry at most ${limits.maxPerMessage} attachments`,
      });
    }

    // **Outside the transaction, and before it opens.** Each confirm is a
    // network call to storage-service; holding a Prisma transaction open across
    // N of them is the shape that looks fine in a test and exhausts the
    // connection pool under load.
    const { confirmed, skippedAttachments, confirmedIds } =
      await this.binder.confirmNewAttachments(request.attachments, context);

    // Outside the `try` because the `catch` below is narrow on purpose: it
    // exists to turn ONE error — the unique-constraint violation on
    // `client_message_id` — into the original message. Building this object
    // cannot throw, and widening the block to cover statements that cannot fail
    // makes the handler look like it is catching more than it is.
    const data = {
      ticketId: ticket.id,
      senderId,
      content,
      isInternalNote: request.isInternalNote,
      clientMessageId: request.clientMessageId ?? null,
      answerAskedAt:
        request.invokeAi || request.answerStreams ? new Date() : null,
      // Written WITH the message rather than after it, so there is no instant
      // at which the message exists without the files it was sent with — which
      // is the instant `invokeAi` used to run in.
      attachments: { create: confirmed },
    };

    let message: MessageWithAttachments;
    try {
      // **An inbound email's dedup row shares this insert's transaction** —
      // `client_message_id` above cannot serve: it is a UUID
      // column, and it is scoped to a ticket, while inbound dedup must also
      // work for the mail that CREATES one.
      //
      // The two idempotency keys coexist rather than compete — a WebSocket
      // re-emit and a provider redelivery are different events, and a message
      // that is both is deduped by whichever arrives second.
      //
      // **So do the files confirmed at upload**: their rows are consumed with
      // the insert, so a file joins exactly one message.
      const write = () =>
        this.prisma.scoped(context).$transaction(async (tx) => {
          const created = await tx.ticketMessage.create({
            data,
            include: { attachments: true },
          });
          if (request.inboundMessageId) {
            await recordInboundEmail(
              tx,
              ticket.organizationId,
              request.inboundMessageId,
              ticket.id,
            );
          }
          await consumeConfirmed(tx, confirmedIds);
          return created;
        });
      message = request.inboundMessageId
        ? await withInboundDedup(write)
        : confirmedIds.length > 0
          ? await write()
          : await this.prisma.scoped(context).ticketMessage.create({
              data,
              include: { attachments: true },
            });
    } catch (error) {
      // The race the index exists for. The winner's row is the answer.
      if (isUniqueConstraintViolation(error) && request.clientMessageId) {
        const winner = await this.findByClientMessageId(
          ticket.id,
          request.clientMessageId,
          context,
        );
        if (winner)
          return {
            message: this.respond(winner, context),
            skippedAttachments,
            alreadyStored: true,
          };
      }
      throw error;
    }

    this.publishCreated(ticket, message);

    if (request.generatedFromId) {
      // AFTER the message is committed, and non-blocking on failure. The reply
      // is already sent and the user has already seen it — losing it to
      // protect a metric would be exactly the wrong trade.
      //
      // Awaited rather than fire-and-forget because the comparison is what
      // decides ACCEPTED vs EDITED, and a sweep that later marked a SENT draft
      // DISCARDED would corrupt the one number justifying the co-pilot.
      await this.ledger.recordOutcome(
        request.generatedFromId,
        message.id,
        message.content,
        ticket.id,
        context,
      );
    }

    if (request.invokeAi) {
      // Not awaited: the caller's own message is committed and is all this RPC
      // returns, and an answer outlasts the caller's deadline. The handler
      // catches everything it can throw.
      inBackground(this.tryAppendAiReply(ticket, context));
    }

    return {
      message: this.respond(message, context),
      skippedAttachments,
      alreadyStored: false,
    };
  }

  /**
   * Has the assistant answer a message already stored, as `invokeAi` does for a
   * new one. Returns before the answer is written, and answers every time it is
   * called: the gateway claims a message's answer before it asks.
   *
   * @throws NOT_FOUND unless the caller sent that message, as a reply, on a
   * ticket they can see.
   */
  async answerMessage(
    request: AnswerMessageRequest,
    context: CallerContext,
  ): Promise<AnswerMessageResponse> {
    const ticket = await this.tickets.load(request.ticketId, context);
    const senderId = requireActor(context);
    this.assertMayPost(ticket, senderId);
    const message = await this.prisma.scoped(context).ticketMessage.findFirst({
      where: {
        id: request.messageId,
        ticketId: ticket.id,
        senderId,
        isInternalNote: false,
      },
      select: { id: true },
    });
    if (!message) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'Message not found',
      });
    }

    await this.markAsked(message.id, context);
    inBackground(this.tryAppendAiReply(ticket, context));
    return {};
  }

  /**
   * The person stopped the streamed answer to their own message: it isn't lost,
   * so nobody is asked to answer it. Nothing happens for another's message.
   */
  async stopAnswer(
    request: StopAnswerRequest,
    context: CallerContext,
  ): Promise<StopAnswerResponse> {
    await this.prisma.scoped(context).ticketMessage.updateMany({
      where: {
        id: request.messageId,
        ticketId: request.ticketId,
        senderId: requireActor(context),
      },
      data: { answerAskedAt: null },
    });
    return {};
  }

  /**
   * Hands every question whose answer was lost to a person, as its author: a
   * pod that died or a stop that cut the answer off left nothing in the thread.
   *
   * Then announces the earlier hand-overs nobody was told about.
   *
   * @returns how many were handed over.
   * @throws when any failed, once the rest are done, so the run is recorded as
   *   failed. A failed hand-over stored nothing, so its question is found again.
   */
  async handOverLost(): Promise<number> {
    const lost = await findLost(this.prisma.unscoped('cross-tenant job'));
    let handedOver = 0;
    let failed = 0;
    for (const question of lost) {
      const context = asAuthor(question.organizationId, question.authorId);
      try {
        if (
          await this.handOver(question, context, (tx) =>
            claimLost(tx, question),
          )
        ) {
          handedOver += 1;
        }
      } catch (error) {
        failed += 1;
        this.logger.error(
          `Could not hand over ticket ${question.id}, whose answer was lost: ${formatErrorMsg(error)}`,
        );
      }
    }
    const unannounced = await this.announceHandOvers();
    if (failed + unannounced > 0) {
      throw new Error(
        `${failed} lost answer(s) not handed over, ${unannounced} hand-over(s) not announced`,
      );
    }
    return handedOver;
  }

  private async markAsked(
    messageId: string,
    context: CallerContext,
  ): Promise<void> {
    await this.prisma.scoped(context).ticketMessage.update({
      where: { id: messageId },
      data: { answerAskedAt: new Date() },
    });
  }

  /**
   * Persists a STREAMED AI answer, write #2.
   *
   * **The gateway holds the stream; this still holds the write.** Tokens have
   * to reach a socket and this service has none, so `Chat` is opened at the
   * gateway — but if the row were also written there, the streamed reply and
   * the unary `invoke_ai` reply would be two different rows written two
   * different ways, and the first divergence would be a generated message that
   * never published `ticket.message_created` and so never notified anybody.
   *
   * So this shares everything below the surface with {@link tryAppendAiReply}:
   * null sender, `isAiGenerated`, and the same `publishCreated`.
   *
   * **No `clientMessageId` and no idempotency.** The caller is a stream that
   * completed exactly once; a retry here would mean a second generation, which
   * is a second charge and a different answer — not the same write arriving
   * twice.
   */
  async appendAiMessage(
    request: AppendAiMessageRequest,
    context: CallerContext,
  ): Promise<MessageResponse> {
    // The SAME tenant and visibility check every other write runs. It is what
    // stops this RPC being a way to write into a ticket the caller cannot see,
    // and it is the only check available: the content is trusted because the
    // only caller is the gateway's relay, which took it from rag-service.
    const ticket = await this.tickets.load(request.ticketId, context);
    const content = this.requireContent(request.content);

    const message = await this.prisma.scoped(context).ticketMessage.create({
      data: {
        ticketId: ticket.id,
        // No sender. Attributing a generated message to a real person would
        // put words in their mouth in a permanent record.
        senderId: null,
        content,
        isAiGenerated: true,
        // **Persisted, where it used to be dropped**. The gateway
        // held this in the completion frame and threw it away on write, so once
        // the socket closed a thread could not tell a refusal from an answer.
        answerStatus: fromProtoMessageAnswerStatus(request.answerStatus),
        // Absent wrapper → column stays NULL. Never default it to `[]`: that
        // would record "cited nothing" for a caller that said nothing.
        ...(request.citations
          ? { citations: toStoredCitations(request.citations.items) }
          : {}),
      },
      include: { attachments: true },
    });

    // This is what puts `message:new` in the ticket room. The
    // socket that asked for the stream gets `ai:stream:done` as well, and the
    // two are not duplication: one settles a pending request, the other tells
    // a thread something appeared.
    this.publishCreated(ticket, message);

    if (request.generationId) {
      // Closes the acceptance loop for a streamed answer exactly as a
      // co-pilot draft does — the text was sent verbatim, so this records
      // ACCEPTED rather than leaving the row looking DISCARDED.
      await this.ledger.recordOutcome(
        request.generationId,
        message.id,
        message.content,
        ticket.id,
        context,
      );
    }

    return this.respond(message, context);
  }

  /**
   * Marks a message as unusable for AI context.
   *
   * **The row survives and stays visible.** A refused message is the record of
   * what somebody attempted, and its position in the timeline is real — the
   * same reason `redactedAt` keeps its row. What changes is that no transcript
   * builder will hand it to a model again.
   *
   * **Not `isInternalNote`-shaped, and the difference is the whole design.** An
   * internal note must never reach the caller, so it is stripped in a `where`
   * clause. This one may reach the caller; it must not reach a prompt.
   *
   * Idempotent: setting the flag twice is the same as setting it once, which
   * matters because the caller is a failure path that may be retried.
   */
  async excludeFromAiContext(
    request: ExcludeFromAiContextRequest,
    context: CallerContext,
  ): Promise<MessageResponse> {
    const message = await this.loadMessage(
      request.ticketId,
      request.messageId,
      context,
    );

    const updated = await this.prisma.scoped(context).ticketMessage.update({
      where: { id: message.id },
      data: { excludedFromAiContext: true },
      include: { attachments: true },
    });

    return this.respond(updated, context);
  }

  /**
   * Edit, inside the rules.
   *
   * Two distinct permissions, and they do NOT overlap:
   *   - the sender may edit their own message, briefly
   *   - a moderator may edit an INTERNAL NOTE at any time
   *
   * A moderator editing somebody else's public message is refused, and that is
   * the important half: an agent rewriting a customer's words in the permanent
   * thread is exactly the thing an audit timeline exists to make impossible.
   */
  async updateMessage(
    request: UpdateMessageRequest,
    context: CallerContext,
  ): Promise<MessageResponse> {
    const existing = await this.loadMessage(
      request.ticketId,
      request.messageId,
      context,
    );
    const content = this.requireContent(request.content);

    if (existing.redactedAt) {
      // Editing a redacted message would put content back where a moderator
      // deliberately removed it.
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: 'A redacted message cannot be edited',
      });
    }
    if (existing.isAiGenerated) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: 'A generated message cannot be edited',
      });
    }

    this.assertMayEdit(existing, context);

    const message = await this.prisma.scoped(context).ticketMessage.update({
      where: { id: existing.id },
      data: { content, editedAt: new Date() },
      include: { attachments: true },
    });

    // Published for the same reason the create is: without it a
    // socket showing the thread keeps the pre-edit text until it refreshes, and
    // an edit nobody sees is indistinguishable from an edit that did not save.
    this.events.publish({
      pattern: TICKET_PATTERNS.messageUpdated,
      organizationId: existing.organizationId,
      ticketId: message.ticketId,
      occurredAt: new Date().toISOString(),
      messageId: message.id,
      content: message.content,
      // Routes the relay's room split. Read from the stored row rather than the
      // request, because only the row knows.
      isInternalNote: message.isInternalNote,
      editedAt: (message.editedAt ?? new Date()).toISOString(),
    });

    return this.respond(message, context);
  }

  /**
   * Redaction, not deletion.
   *
   * The row survives with a placeholder in place of its content, because its
   * POSITION in the timeline is the thing worth keeping: a thread that silently
   * loses a message reads as though the conversation never had that turn, and
   * the reply after it stops making sense. Same reasoning as Domain E's
   * `notifications` choosing `archived_at` over `deleted_at`.
   */
  async redactMessage(
    request: RedactMessageRequest,
    context: CallerContext,
  ): Promise<RedactMessageResponse> {
    const existing = await this.loadMessage(
      request.ticketId,
      request.messageId,
      context,
    );
    const actorId = requireActor(context);

    if (!this.canModerate(context)) {
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message:
          'Redacting a message requires the ticket.message.moderate permission',
      });
    }
    if (existing.redactedAt) {
      // A second redaction would move `redacted_at` forward and record a new
      // redactor for something already gone — rewriting the audit trail of the
      // very action the trail exists for.
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: 'That message is already redacted',
      });
    }

    const message = await this.prisma.scoped(context).ticketMessage.update({
      where: { id: existing.id },
      data: {
        content: REDACTED_MESSAGE_PLACEHOLDER,
        redactedAt: new Date(),
        redactedById: actorId,
      },
      include: { attachments: true },
    });

    // **No content on the wire**. The moderator removed those
    // words; shipping them in the removal notice would be the most direct way
    // to defeat the redaction.
    this.events.publish({
      pattern: TICKET_PATTERNS.messageRedacted,
      organizationId: existing.organizationId,
      ticketId: message.ticketId,
      occurredAt: new Date().toISOString(),
      messageId: message.id,
      isInternalNote: message.isInternalNote,
      redactedAt: (message.redactedAt ?? new Date()).toISOString(),
    });

    return { message: this.respond(message, context) };
  }

  // ------------------------------------------------------------------------- Attachments

  /**
   * Presign an attachment upload.
   *
   * **`messageId` is optional**. With one, this attaches to a
   * message that already exists and nothing changes. Without one, the client is
   * uploading files it will hand to `CreateMessage`, which is the only ordering
   * in which a first-turn attachment can be read by that turn's answer.
   *
   * The per-message CAP is enforced HERE **when there is a message**, before
   * storage-service is called at all.2 test 1 asks for exactly that.
   * Checking it downstream instead would hand a caller who is already at the
   * cap a perfectly usable upload URL, and they would only discover the refusal
   * after uploading the bytes. With no message there is nothing to count, so
   * `CreateMessage` enforces the same cap over the list it is given — a
   * presigned URL that is never bound costs an orphaned object, which is a
   * class that already exists.
   */
  async uploadAttachment(
    request: UploadAttachmentRequest,
    context: CallerContext,
  ): Promise<PresignAttachmentResponse> {
    // The ticket is loaded whenever there is one. It is what authorizes the
    // write, and `loadMessage` was carrying that check as a side effect —
    // dropping it for the message-less path would let anyone presign into any
    // ticket's prefix. With no ticket the file is the caller's own, under their
    // own prefix, until `CreateTicket` binds it: nothing to authorize beyond
    // the caller and the tenant's limits below.
    const ticket = request.ticketId
      ? await this.tickets.load(request.ticketId, context)
      : null;

    const message =
      ticket && request.messageId
        ? await this.loadMessage(ticket.id, request.messageId, context)
        : null;

    const limits = await this.authReference.getAttachmentLimits(context);

    if (exceedsLimit(request.fileSizeBytes, limits.maxBytes)) {
      // The tenant's own ceiling, refused BEFORE a URL is signed. The DTO's
      // `@Max` already rejected anything over the platform constant; this is
      // the narrower number, and it has to be checked here because a decorator
      // argument is evaluated once at class-definition time and can never carry
      // a per-tenant value.
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: `This workspace does not accept attachments over ${limits.maxBytes} bytes`,
      });
    }

    if (message) {
      const existing = await this.prisma
        .scoped(context)
        .messageAttachment.count({
          where: { messageId: message.id },
        });
      if (existing >= limits.maxPerMessage) {
        throw new RpcException({
          code: status.FAILED_PRECONDITION,
          message: `A message can carry at most ${limits.maxPerMessage} attachments`,
        });
      }
    }

    try {
      const presigned = await this.storage.presignAttachment(
        {
          // Absent before the ticket exists: the caller's own opening file.
          ticketId: ticket?.id,
          // Absent when there is no message yet: storage-service omits the
          // segment rather than filling it with a placeholder.
          messageId: message?.id,
          contentType: request.mimeType,
          sizeBytes: request.fileSizeBytes,
          fileName: request.fileName,
        },
        context,
      );

      return {
        uploadUrl: presigned.uploadUrl,
        uploadMethod: presigned.uploadMethod,
        uploadHeaders: presigned.uploadHeaders,
        objectPath: presigned.objectPath,
        expiresAt: toProtoTimestamp(presigned.expiresAt),
      };
    } catch (error) {
      throw storageClientError(error);
    }
  }

  /**
   * `uploadAttachment` with the PUT done server-side: storage-service fetches the
   * bytes from `sourceUrl` and lands them where a presigned upload would, and
   * the returned path is handed to `CreateMessage` like a client's.
   *
   * The same authorisation, in the same order, because it is the same write:
   * the ticket is LOADED first (it is what authorises a write under its prefix
   * — skipping it would let anyone ingest into any ticket's), then the tenant's
   * attachment limits, and a claimed size over `maxBytes` is refused before
   * storage-service is called. The tenant's `maxBytes` is also handed on, so
   * the stream is cut at the same number the claim was judged against.
   *
   * There is never a message on this path, so there is nothing to count here;
   * `CreateMessage` enforces the per-message cap over the list it is given.
   *
   * This service is handed a URL and a filename and hands them on — it does not
   * learn what an email is.
   *
   * @throws RpcException `NOT_FOUND` for a ticket the caller cannot see,
   * `FAILED_PRECONDITION` for a size over the tenant's limit, and storage's own
   * verdict otherwise (see `StorageReferenceService.asIngestError`).
   */
  async ingestAttachment(
    request: IngestAttachmentRequest,
    context: CallerContext,
  ): Promise<IngestAttachmentResponse> {
    // No ticket for a mail that opens one: the file is the routed sender's
    // own until `CreateTicket` binds it.
    const ticket = request.ticketId
      ? await this.tickets.load(request.ticketId, context)
      : null;
    const limits = await this.authReference.getAttachmentLimits(context);

    if (exceedsLimit(request.fileSizeBytes, limits.maxBytes)) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: `This workspace does not accept attachments over ${limits.maxBytes} bytes`,
      });
    }

    return this.storage.ingestAttachment(
      {
        ticketId: ticket?.id,
        contentType: request.mimeType,
        sizeBytes: request.fileSizeBytes,
        fileName: request.fileName,
        sourceUrl: request.sourceUrl,
        maxBytes: limits.maxBytes,
      },
      context,
    );
  }

  /**
   * Confirm, then write the row.
   *
   * The size and type stored are the ones storage-service read back from the
   * OBJECT, not the ones the client declared at presign — those were a hint for
   * the policy check, and a row built from them would record whatever the
   * client felt like claiming.
   */
  async confirmAttachment(
    request: ConfirmAttachmentRequest,
    context: CallerContext,
  ): Promise<AttachmentResponse> {
    const message = await this.loadMessage(
      request.ticketId,
      request.messageId,
      context,
    );

    let confirmed: Awaited<
      ReturnType<StorageReferenceService['confirmUpload']>
    >;
    try {
      confirmed = await this.storage.confirmUpload(request.objectPath, context);
    } catch (error) {
      throw storageClientError(error);
    }

    const attachment = await this.prisma
      .scoped(context)
      .messageAttachment.create({
        data: {
          messageId: message.id,
          fileName: requireFileName(request.fileName),
          // An object PATH, never a URL. Reads resolve it to a fresh signed URL
          // per request, so revoking access takes effect on the NEXT read rather
          // than whenever a stored URL happens to expire.
          //
          // The CONFIRMED path — the object moved out of `pending/` on the way
          // through, so `request.objectPath` is where it no
          // longer is.
          fileUrl: confirmed.objectPath,
          fileSizeBytes: BigInt(confirmed.sizeBytes),
          mimeType: confirmed.contentType,
          // The same rule as the nested route, through the same helper — the
          // eligibility decision exists once, so the two paths cannot disagree
          // about which types get text.
          extractedText: await this.binder.extractIfParseable(
            confirmed.objectPath,
            confirmed.contentType,
            context,
          ),
        },
      });

    return toAttachmentResponse(attachment, message.ticketId);
  }

  async listAttachments(
    request: ListAttachmentsRequest,
    context: CallerContext,
  ): Promise<ListAttachmentsResponse> {
    const message = await this.loadMessage(
      request.ticketId,
      request.messageId,
      context,
    );

    const items = await this.prisma.scoped(context).messageAttachment.findMany({
      where: { messageId: message.id },
      orderBy: { createdAt: 'asc' },
    });

    return {
      items: items.map((item) => toAttachmentResponse(item, message.ticketId)),
    };
  }

  /**
   * The ACL is re-checked HERE, before anything is signed.
   *
   * `message_attachments` has no tenant column of its own — it reaches one only
   * through message -> ticket -> organization — so a lookup by attachment id
   * alone would happily hand another tenant's file to whoever guessed its id.
   * The join back to a ticket the caller may see is the whole check, and it
   * runs BEFORE the storage call rather than being delegated to it, because
   * `storage-service` does not know this ticket's ACL and never will.
   */
  async downloadAttachment(
    request: DownloadAttachmentRequest,
    context: CallerContext,
  ): Promise<DownloadAttachmentResponse> {
    const { attachment } = await this.loadAttachment(
      request.attachmentId,
      context,
    );

    const signed = await this.storage.resolveReadUrl(
      attachment.fileUrl,
      context,
    );

    if (!signed) {
      // The row exists but the object does not — a delete that outran its row,
      // or a bucket restored from a backup the database has moved past.
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'That file is no longer available',
      });
    }

    return {
      downloadUrl: signed.url,
      expiresAt: toProtoTimestamp(signed.expiresAt),
    };
  }

  /**
   * A HARD delete, plus the async object removal.
   *
   * Attachments have no independent soft-delete story: they follow their
   * message, and a "deleted" attachment row that every listing had to remember
   * to filter would be a filter waiting to be forgotten. The FILE goes through
   * the same at-most-once supersede event everything else uses.
   *
   * **Who may:** a moderator, always; a message's sender while they may still
   * edit it (`editableUntil`), so not on a redacted or generated message; the
   * ticket's author for the opening's files, when they raised it themselves,
   * inside the same window (`openingFilesDeletableUntil`). Anyone else is
   * refused, after the window too: 403 rather than an edit's 400, because it
   * is a question of who, not of a request that came too late to be valid.
   */
  async deleteAttachment(
    request: DeleteAttachmentRequest,
    context: CallerContext,
  ): Promise<DeleteAttachmentResponse> {
    const { attachment, message, ticket } = await this.loadAttachment(
      request.attachmentId,
      context,
    );

    const mayDelete =
      this.canModerate(context) ||
      (message
        ? this.editableUntil(message, context) !== null
        : this.tickets.openingFilesDeletableUntil(ticket, context) !== null);
    if (!mayDelete) {
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message:
          'Only a moderator, or its sender while they may still edit, can remove this file',
      });
    }

    await this.prisma.scoped(context).messageAttachment.delete({
      where: { id: attachment.id },
    });

    // AFTER the commit. An object deleted before the row would leave a row
    // pointing at nothing if the delete then failed.
    this.storage.emitSuperseded(
      attachment.fileUrl,
      SupersededReason.RECORD_DELETED,
    );

    return {};
  }

  // -------------------------------------------------------------------------

  /** The transcript the gateway sends with a streamed answer. */
  async getAiTranscript(
    request: GetAiTranscriptRequest,
    context: CallerContext,
  ): Promise<GetAiTranscriptResponse> {
    const ticket = await this.access.load(request.ticketId, context);

    return { turns: await this.publicTranscript(ticket.id, context) };
  }

  /**
   * The conversation a model reads before its answer is posted to the thread,
   * oldest first: the opening question, then the newest `AI_TRANSCRIPT_TURNS`
   * messages. The opening is left out once the thread fills that window.
   *
   * Never carries an internal note, a refused message or a refused opening's
   * text, whoever `context` is.
   */
  private async publicTranscript(
    ticketId: string,
    context: CallerContext,
  ): Promise<ConversationTurn[]> {
    const messages = await this.prisma.scoped(context).ticketMessage.findMany({
      // Not `internalNoteScope`: it lets an agent's notes through, and the
      // answer is posted where the customer reads it.
      where: { ticketId, excludedFromAiContext: false, isInternalNote: false },
      // NEWEST first so `take` keeps the tail; reversed below into reading
      // order. `asc` here would take the first forty turns instead.
      orderBy: { createdAt: 'desc' },
      select: { content: true, senderId: true, isAiGenerated: true },
      take: AI_TRANSCRIPT_TURNS,
    });
    const turns = messages.reverse().map((message) => ({
      role: transcriptRole(message),
      content: message.content,
    }));
    if (turns.length === AI_TRANSCRIPT_TURNS) return turns;

    // The opening question is the description, which isn't a message.
    const opening = await this.prisma.scoped(context).ticket.findUnique({
      where: { id: ticketId },
      select: { description: true, openingExcludedFromAiContext: true },
    });
    if (!opening?.description) return turns;

    return [
      {
        role: 'user',
        content: opening.openingExcludedFromAiContext
          ? OPENING_WITHHELD
          : opening.description,
      },
      ...turns,
    ];
  }

  /**
   * The second write of `invokeAi`, isolated so its failure cannot reach the
   * first.
   */
  private async tryAppendAiReply(
    ticket: NotifiableTicket,
    context: CallerContext,
  ): Promise<void> {
    const { id: ticketId } = ticket;

    if (!this.rag.isAvailable) {
      this.logger.debug(
        `AI reply skipped for ticket ${ticketId}: rag-service is not configured`,
      );
      await this.tryHandOver(ticket, context);
      return;
    }

    try {
      // The thread so far, so the reply answers the conversation rather than
      // the last line of it. rag-service owns no conversation rows — a second
      // copy in a second database is a consistency problem nobody asked for.
      const history = await this.publicTranscript(ticketId, context);

      // Same two decisions as the co-pilot path, made by the same service —
      // This one replies to a customer directly, so a screenshot it
      // could not see produces an answer about the text alone.
      const attachments = await this.aiAttachments.forLastUserMessage(
        ticketId,
        context,
        { includeNotes: false },
      );

      const draft = await this.rag.generateReplyDraft(
        ticketId,
        history,
        context,
        // No review pass on this path. It appends a message to a
        // customer-visible thread rather than handing an agent a draft to
        // check, so the latency an agent would absorb is latency a customer
        // watches — and the review loop is for the surface where a
        // human reads before sending.
        0,
        attachments.parts,
      );

      const reply = await this.prisma.scoped(context).ticketMessage.create({
        data: {
          ticketId,
          // No sender. Attributing a generated message to a real person would
          // put words in their mouth in a permanent record.
          senderId: null,
          content: draft.content,
          isAiGenerated: true,
          // What kind of answer: a thread says "not in the documents" under a
          // DOC_MISSING one, and offers a person.
          answerStatus: draft.status ?? null,
          modelName: draft.modelName,
          promptTokens: draft.promptTokens,
          completionTokens: draft.completionTokens,
          // This answer never reaches a socket, so the row is the only place
          // its references can live.
          citations: toStoredCitations(draft.citations),
        },
      });

      // **Do not add `recordOutcome` here.** This path books its generation as
      // `purpose=DRAFT`, inside the co-pilot acceptance rate, and its text
      // always equals the draft — so every call would record ACCEPTED and push
      // that rate toward 100%. See known-gaps #33.

      this.publishCreated(ticket, reply);
    } catch (error) {
      this.logger.error(
        `AI reply failed for ticket ${ticketId}: ${formatErrorMsg(error)}`,
      );

      // **The same write-back as the co-pilot path**, and the
      // reason it is here too: this surface auto-replies on every customer
      // message, so a refused question left in the transcript is re-sent to the
      // model on the customer's very next line.
      //
      // Swallowed like everything else in this handler. The caller's own
      // message is already committed and is what the RPC promises to return; a
      // failed bookkeeping write must not turn that into an error.
      await this.excludeRefused(ticketId, error, context);

      // At the budget cap the question goes to a person, as a streamed answer
      // at the cap does: nothing else would ever answer it.
      if (isAtCap(error)) {
        await this.escalateAtCap(ticketId, context);
      } else {
        await this.tryHandOver(ticket, context);
      }
    }
  }

  /** {@link handOver}, logged when it fails: the question itself is stored. */
  private async tryHandOver(
    ticket: NotifiableTicket,
    context: CallerContext,
  ): Promise<void> {
    try {
      await this.handOver(ticket, context, () => Promise.resolve(true));
    } catch (error) {
      this.logger.error(
        `Could not hand over ticket ${ticket.id} after a failed answer: ${formatErrorMsg(error)}`,
      );
    }
  }

  /**
   * Gives a question the assistant couldn't answer to a person: says so in the
   * thread, and escalates so the person who'll reply is real.
   *
   * `take` runs in the notice's transaction, with the ticket locked, and says
   * whether the question still needs one.
   *
   * The notice, the escalation and what `take` writes are stored together or
   * not at all. The announcement follows; one that fails is logged and made
   * again by {@link announceHandOvers}.
   *
   * @returns `false`, with nothing written, when a person already has the
   *   ticket or `take` declined.
   */
  private async handOver(
    ticket: NotifiableTicket,
    context: CallerContext,
    take: (tx: ScopedTransaction) => Promise<boolean>,
  ): Promise<boolean> {
    const notice = await this.prisma
      .scoped(context)
      .$transaction(async (tx) => {
        if (!(await lockWaiting(tx, ticket.id)) || !(await take(tx))) {
          return null;
        }
        const stored = await tx.ticketMessage.create({
          data: {
            ticketId: ticket.id,
            senderId: null,
            content: HAND_OVER,
            isAiGenerated: true,
            modelName: '',
            unannouncedSince: new Date(),
          },
        });
        await this.tickets.escalateWithin(
          tx,
          ticket.id,
          HAND_OVER_REASON,
          context,
        );
        return stored;
      });
    if (!notice) return false;

    try {
      await this.announceHandOver(ticket, notice, context);
    } catch (error) {
      this.logger.error(
        `Ticket ${ticket.id} was handed to a person but not announced; it will be again: ${formatErrorMsg(error)}`,
      );
    }
    return true;
  }

  /** Tells both sides of a hand-over, and records that the broker has it. */
  private async announceHandOver(
    ticket: NotifiableTicket,
    notice: TicketMessage,
    context: CallerContext,
  ): Promise<void> {
    await this.events.publishConfirmed([createdEvent(ticket, notice)]);
    await this.tickets.announceEscalation(ticket.id, context);
    await this.prisma.scoped(context).ticketMessage.update({
      where: { id: notice.id },
      data: { unannouncedSince: null },
    });
  }

  /**
   * Announces again each hand-over whose announcement failed.
   *
   * @returns how many failed again; each is logged, and tried next time.
   */
  private async announceHandOvers(): Promise<number> {
    const notices = await this.prisma
      .unscoped('cross-tenant job')
      .ticketMessage.findMany({
        // A minute, so a hand-over still being announced isn't announced twice.
        where: {
          unannouncedSince: { lt: new Date(Date.now() - 60_000) },
          ticket: { deletedAt: null },
        },
        orderBy: { unannouncedSince: 'asc' },
        take: HANDOVER_BATCH,
        include: { ticket: true },
      });
    let failed = 0;
    for (const { ticket, ...notice } of notices) {
      try {
        await this.announceHandOver(
          ticket,
          notice,
          asAuthor(ticket.organizationId, ticket.authorId),
        );
      } catch (error) {
        failed += 1;
        this.logger.error(
          `Hand-over of ticket ${ticket.id} still not announced: ${formatErrorMsg(error)}`,
        );
      }
    }
    return failed;
  }

  private async escalateAtCap(
    ticketId: string,
    context: CallerContext,
  ): Promise<void> {
    try {
      await this.tickets.escalateTicket(
        {
          ticketId,
          reason: AT_CAP_REASON,
        },
        context,
      );
    } catch (error) {
      this.logger.error(
        `Could not escalate ticket ${ticketId} at the AI cap: ${formatErrorMsg(error)}`,
      );
    }
  }

  /**
   * Marks a refused message so it cannot reach a later prompt.
   *
   * **Only on an actual refusal.** A timeout, an outage or a cap are different
   * failures whose message is perfectly usable next time, and excluding on
   * those would shrink a thread's context whenever the provider had a bad
   * minute.
   */
  private async excludeRefused(
    ticketId: string,
    error: unknown,
    context: CallerContext,
  ): Promise<void> {
    if (!isDraftRefusal(error)) return;

    try {
      await this.aiAttachments.markRefused(ticketId, context, {
        includeNotes: false,
      });
    } catch (writeError) {
      this.logger.error(
        `Could not exclude a refused message from AI context: ${formatErrorMsg(writeError)}`,
      );
    }
  }

  /**
   * Takes the TICKET, not just its tenant.
   *
   * The event now carries `requesterId` and `assigneeId` so Domain E can notify
   * *the other party* — the requester when an agent wrote it, the assignee when
   * the requester did — which is undecidable from `senderId` alone. Passing the
   * ticket here rather than re-reading it in the consumer is what keeps the
   * fan-out free of an RPC per message, and messages are the
   * highest-volume event in the system.
   */
  private publishCreated(
    ticket: NotifiableTicket,
    message: TicketMessage,
  ): void {
    this.events.publish(createdEvent(ticket, message));
  }

  /**
   * The message as this caller reads it: with `editableUntil`, when they may
   * still edit it.
   */
  private respond(
    message: MessageWithAttachments,
    context: CallerContext,
  ): MessageResponse {
    return {
      ...toMessageResponse(message),
      editableUntil: toProtoTimestamp(this.editableUntil(message, context)),
    };
  }

  /**
   * Until when this caller may edit the message, by {@link assertMayEdit}'s
   * rules: the sender until the window closes; a moderator, an internal note
   * with no window ({@link NO_EDIT_DEADLINE}); anyone else, or a redacted or
   * generated message, never (`null`).
   */
  private editableUntil(
    message: TicketMessage,
    context: CallerContext,
  ): Date | null {
    if (message.redactedAt || message.isAiGenerated) return null;
    if (message.isInternalNote && this.canModerate(context)) {
      return NO_EDIT_DEADLINE;
    }
    if (!context.sub || message.senderId !== context.sub) return null;

    return editWindowEnd(message.createdAt, this.editWindowMinutes);
  }

  /**
   * Who may edit THIS message.
   *
   * Split out so both conditions are visible together — read as one `if`, the
   * moderator branch looks like it widens the sender branch, when in fact it is
   * a narrower, different right.
   */
  private assertMayEdit(message: TicketMessage, context: CallerContext): void {
    const actorId = requireActor(context);

    if (message.isInternalNote && this.canModerate(context)) return;

    if (message.senderId !== actorId) {
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message: 'Only the sender may edit a message',
      });
    }

    if (!editWindowEnd(message.createdAt, this.editWindowMinutes)) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: `A message can only be edited within ${this.editWindowMinutes} minutes of posting`,
      });
    }
  }

  /**
   * Queue access is what makes somebody an agent. A ticket's author holds none
   * of it and must not see the notes written ABOUT their ticket.
   *
   * Delegates rather than re-deriving: the status-change reason follows the
   * same rule, and two copies of "who is an agent" would be two things to keep
   * in step.
   */
  private canSeeInternalNotes(context: CallerContext): boolean {
    return this.access.isAgent(context);
  }

  /**
   * Who may post in a thread, by REST, socket or email alike: its author and
   * its current assignee, never on a closed ticket.
   *
   * `ticket.read.all` is NOT here. Seeing every thread lets an agent oversee
   * them, not reply in one as the organization: a ticket's answers come from
   * the person who holds it. The gateways' socket checks state the same rule
   * so the refusal can reach the ack; this is the one that decides.
   *
   * An inbound email reply reaches here as its sender, already narrowed to
   * tickets they raised or hold, and a closed ticket is reopened before it.
   */
  private assertMayPost(
    ticket: {
      authorId: string;
      currentAssigneeId: string | null;
      status: string;
    },
    senderId: string,
  ): void {
    if (assertKnownStatus(ticket.status) === TicketStatus.CLOSED) {
      throw new RpcException({
        code: status.FAILED_PRECONDITION,
        message: 'This ticket is closed. Reopen it to post a reply',
      });
    }
    if (ticket.authorId !== senderId && ticket.currentAssigneeId !== senderId) {
      throw new RpcException({
        code: status.PERMISSION_DENIED,
        message:
          'Only the ticket’s requester and its assignee can post in this thread',
      });
    }
  }

  private canModerate(context: CallerContext): boolean {
    return context.permissionCodes.includes('ticket.message.moderate');
  }

  private requireContent(content: string): string {
    const trimmed = content?.trim() ?? '';

    if (!trimmed) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'A message cannot be empty',
      });
    }
    if (trimmed.length > MAX_MESSAGE_CONTENT_LENGTH) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: `A message cannot exceed ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
      });
    }

    return trimmed;
  }

  /**
   * An earlier message with this client id, or null.
   *
   * Scoped to the TICKET as well as the id, matching the index: uniqueness is
   * per ticket, so a client reusing an id across threads gets two messages
   * rather than one collision — which is right, since those are two intents.
   */
  private async findByClientMessageId(
    ticketId: string,
    clientMessageId: string,
    context: CallerContext,
  ): Promise<MessageWithAttachments | null> {
    return this.prisma.scoped(context).ticketMessage.findFirst({
      where: { ticketId, clientMessageId },
      include: { attachments: true },
    });
  }

  /**
   * A message on a ticket the caller may see — and subject to the SAME note
   * filter as the list.
   *
   * Without the filter here, a non-agent who guessed a note's id could read it
   * one at a time, which is the list endpoint's protection undone by a
   * different route.
   */
  private async loadMessage(
    ticketId: string,
    messageId: string,
    context: CallerContext,
  ): Promise<LoadedMessage> {
    const ticket = await this.tickets.load(ticketId, context);

    const message = await this.prisma.scoped(context).ticketMessage.findFirst({
      where: {
        id: messageId,
        ticketId: ticket.id,
        ...this.access.internalNoteScope(context),
      },
    });
    if (!message) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No message with that id on this ticket',
      });
    }

    // The TENANT rides along, taken from the ticket this already loaded.
    // `ticket_messages` has no `organization_id` of its own — it is scoped
    // through its ticket — and the edit and redaction events both need one. The
    // alternative is a second read of a row already in memory.
    return { ...message, organizationId: ticket.organizationId };
  }

  /**
   * An attachment on a ticket the caller may see, or NOT_FOUND.
   *
   * On a message, or on the ticket's opening: the opening isn't an internal
   * note, so only the ticket's own visibility applies to its files.
   *
   * NOT_FOUND for both "no such attachment" and "not yours" — telling the two
   * apart turns id enumeration into a tenant-membership oracle.
   */
  private async loadAttachment(
    attachmentId: string,
    context: CallerContext,
  ): Promise<{
    attachment: MessageAttachment;
    /** Its message, or `null` for a file on the ticket's opening. */
    message: TicketMessage | null;
    ticket: Ticket;
  }> {
    const attachment = await this.prisma
      .scoped(context)
      .messageAttachment.findUnique({
        where: { id: attachmentId },
        include: { message: true },
      });
    const ticketId = attachment?.message?.ticketId ?? attachment?.ticketId;

    if (
      !attachment ||
      !ticketId ||
      (attachment.message?.isInternalNote && !this.canSeeInternalNotes(context))
    ) {
      throw new RpcException({
        code: status.NOT_FOUND,
        message: 'No attachment with that id',
      });
    }

    // NOT_FOUND if the caller may not see the ticket it hangs off, with the
    // missing attachment's text, so the two can't be told apart.
    const ticket = await this.access.load(
      ticketId,
      context,
      'No attachment with that id',
    );

    return { attachment, message: attachment.message, ticket };
  }
}

/** The ticket's author, acting through a job: their own ticket, no permission. */
function asAuthor(organizationId: string, authorId: string): CallerContext {
  return { ...systemContext(organizationId), sub: authorId };
}

function createdEvent(
  ticket: NotifiableTicket,
  message: TicketMessage,
): TicketMessageCreatedEvent {
  return {
    pattern: TICKET_PATTERNS.messageCreated,
    organizationId: ticket.organizationId,
    ticketId: message.ticketId,
    ticketNumber: Number(ticket.ticketNumber),
    occurredAt: new Date().toISOString(),
    messageId: message.id,
    senderId: message.senderId,
    requesterId: ticket.authorId,
    assigneeId: ticket.currentAssigneeId,
    isAiGenerated: message.isAiGenerated,
    isInternalNote: message.isInternalNote,
    // Computed by the shared helper, never assembled here. Domain E groups on
    // exact string equality, and a second spelling would produce a duplicate
    // notification group nobody would notice until a user complained.
    groupKey: ticketMessageGroupKey(message.ticketId),
  };
}
