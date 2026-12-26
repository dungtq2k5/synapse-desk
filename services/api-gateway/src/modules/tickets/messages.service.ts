import { Injectable } from '@nestjs/common';
import { AnswerStatus, RequestContext } from '@synapsedesk/contracts';
import {
  AiTranscriptTurn,
  DraftCitation,
  GetAiAttachmentsResponse,
  toPageRequest,
  toProtoMessageAnswerStatus,
} from '@synapsedesk/grpc-proto';
import { PaginationResponseDto } from '../../common/dto/rest/pagination-response.dto';
import { AnswerClaimsService, STORED_SECONDS } from './answer-claims.service';
import { MessagesGrpcClient } from './messages-grpc.client';
import {
  attachmentMimeType,
  toAttachmentResponseDto,
  toAttachmentResponseDtos,
  toCreateMessageResponseDto,
  toDownloadDocumentResponseDto,
  toMessagePageDto,
  toMessageResponseDto,
  toPresignAttachmentResponseDto,
} from './message.mapper';
import {
  AttachmentResponseDto,
  CreateMessageResponseDto,
  MessageResponseDto,
  PresignAttachmentResponseDto,
  ConfirmedUploadResponseDto,
} from './dto/rest/message-response.dto';
import {
  ConfirmAttachmentDto,
  CreateMessageDto,
  ListMessagesQueryDto,
  UpdateMessageDto,
  UploadAttachmentDto,
  ConfirmAttachmentUploadDto,
} from './dto/rest/message.dto';
import { DownloadDocumentResponseDto } from '../documents/dto/rest/document-response.dto';

/** The gateway's message surface. Returns REST DTOs; the wire stays in the client. */
@Injectable()
export class MessagesService {
  constructor(
    private readonly messagesGrpcClient: MessagesGrpcClient,
    private readonly answerClaims: AnswerClaimsService,
  ) {}

  async list(
    ticketId: string,
    query: ListMessagesQueryDto,
    context: RequestContext,
  ): Promise<PaginationResponseDto<MessageResponseDto>> {
    return toMessagePageDto(
      await this.messagesGrpcClient.list(
        { ticketId, page: toPageRequest(query) },
        context,
      ),
    );
  }

  /**
   * @param answerStreams The caller streams the answer itself, so
   *   ticket-service only records that one is on its way.
   */
  async create(
    ticketId: string,
    dto: CreateMessageDto,
    context: RequestContext,
    { answerStreams = false }: { answerStreams?: boolean } = {},
  ): Promise<CreateMessageResponseDto> {
    const sent = `${ticketId}:${dto.clientMessageId}`;
    const asks = dto.invokeAi === true || answerStreams;
    const sentBefore =
      asks && dto.clientMessageId
        ? await this.sentBefore(sent, answerStreams)
        : false;
    const response = await this.messagesGrpcClient.create(
      {
        ticketId,
        content: dto.content,
        isInternalNote: dto.isInternalNote,
        invokeAi: dto.invokeAi,
        // Left out unless set: only a socket's question streams.
        ...(answerStreams ? { answerStreams } : {}),
        clientMessageId: dto.clientMessageId,
        attachments: dto.attachments,
        // Closes the acceptance loop — not sending it made every accepted
        // draft look discarded.
        generatedFromId: dto.generatedFromId,
      },
      context,
    );
    const created = toCreateMessageResponseDto(response);
    const { id } = created.message;
    const { alreadyStored } = response;
    if (asks && (alreadyStored ? sentBefore : !answerStreams)) {
      // ticket-service's to answer, unless the caller streams it. Kept from the
      // start: nothing tells the gateway when that answer lands.
      await this.answerClaims.keep(id);
    } else if (asks && !answerStreams) {
      await this.askAgain(ticketId, id, sent, context);
    }

    return created;
  }

  /**
   * Whether this reply was sent over REST before. If ticket-service has it, it
   * is answering it, even when that request got no reply.
   *
   * ponytail: a reply whose socket answer failed, then sent over REST to a
   * timeout, counts as sent and isn't asked again; the lost-answer job hands it
   * to a person. Have ticket-service say who was asked if that is ever seen.
   */
  private async sentBefore(
    sent: string,
    answerStreams: boolean,
  ): Promise<boolean> {
    return answerStreams
      ? this.answerClaims.held(sent)
      : !(await this.answerClaims.take(sent, STORED_SECONDS));
  }

  /**
   * Has a stored message answered whose asking over a socket came to nothing:
   * its answer failed, or was stopped. One still being written, or stored, holds
   * its claim and is left alone.
   */
  private async askAgain(
    ticketId: string,
    messageId: string,
    sent: string,
    context: RequestContext,
  ): Promise<void> {
    if (!(await this.answerClaims.take(messageId))) return;
    try {
      await this.messagesGrpcClient.answerMessage(ticketId, messageId, context);
    } catch (error) {
      await this.answerClaims.release(messageId);
      await this.answerClaims.release(sent);
      throw error;
    }
    await this.answerClaims.keep(messageId);
  }

  /**
   * Persists a streamed AI answer.
   *
   * @param answerStatus What the generation concluded, as the DOMAIN enum.
   */
  async appendAi(
    ticketId: string,
    content: string,
    generationId: string | undefined,
    context: RequestContext,
    answerStatus: AnswerStatus | null,
    citations?: DraftCitation[],
  ): Promise<MessageResponseDto> {
    return toMessageResponseDto(
      await this.messagesGrpcClient.appendAi(
        {
          ticketId,
          content,
          generationId,
          answerStatus: toProtoMessageAnswerStatus(answerStatus),
          // Wrapped only when given: an omitted argument leaves the column
          // NULL, where `{ items: [] }` would record "cited nothing".
          citations: citations ? { items: citations } : undefined,
        },
        context,
      ),
    );
  }

  /**
   * Has ticket-service answer a conversation's opening question (its
   * description). Acknowledged at once; the answer arrives as a message.
   */
  async answerOpening(
    ticketId: string,
    context: RequestContext,
  ): Promise<void> {
    await this.messagesGrpcClient.answerOpening(ticketId, context);
  }

  /** The asker stopped the streamed answer to their own message. */
  async stopAnswer(
    ticketId: string,
    messageId: string,
    context: RequestContext,
  ): Promise<void> {
    await this.messagesGrpcClient.stopAnswer(ticketId, messageId, context);
  }

  async excludeFromAiContext(
    ticketId: string,
    messageId: string,
    context: RequestContext,
  ): Promise<MessageResponseDto> {
    return toMessageResponseDto(
      await this.messagesGrpcClient.excludeFromAiContext(
        ticketId,
        messageId,
        context,
      ),
    );
  }

  async update(
    ticketId: string,
    messageId: string,
    dto: UpdateMessageDto,
    context: RequestContext,
  ): Promise<MessageResponseDto> {
    return toMessageResponseDto(
      await this.messagesGrpcClient.update(
        { ticketId, messageId, content: dto.content },
        context,
      ),
    );
  }

  /**
   * Returns the message rather than nothing: redaction KEEPS the row, and the
   * client needs the placeholder and `redactedAt` to re-render that position.
   */
  async redact(
    ticketId: string,
    messageId: string,
    context: RequestContext,
  ): Promise<MessageResponseDto> {
    const { message } = await this.messagesGrpcClient.redact(
      ticketId,
      messageId,
      context,
    );

    return toMessageResponseDto(message!);
  }

  /**
   * @param ticketId absent before the ticket exists: the file is presigned for
   *   the caller's own ticket opening, for `POST /tickets` or
   *   `POST /chat/conversations` to bind.
   */
  async presignAttachment(
    ticketId: string | undefined,
    messageId: string | undefined,
    dto: UploadAttachmentDto,
    context: RequestContext,
  ): Promise<PresignAttachmentResponseDto> {
    return toPresignAttachmentResponseDto(
      await this.messagesGrpcClient.presignAttachment(
        {
          ticketId,
          messageId,
          fileName: dto.fileName,
          fileSizeBytes: dto.fileSizeBytes,
          mimeType: dto.mimeType,
        },
        context,
      ),
    );
  }

  /** Confirms an upload as soon as it finishes; the write then binds it. */
  async confirmAttachmentUpload(
    dto: ConfirmAttachmentUploadDto,
    context: RequestContext,
  ): Promise<ConfirmedUploadResponseDto> {
    const confirmed = await this.messagesGrpcClient.confirmAttachmentUpload(
      dto.objectPath,
      context,
    );
    return {
      objectPath: confirmed.objectPath,
      sizeBytes: confirmed.sizeBytes,
      contentType: attachmentMimeType('contentType', confirmed.contentType),
    };
  }

  async confirmAttachment(
    ticketId: string,
    messageId: string,
    dto: ConfirmAttachmentDto,
    context: RequestContext,
  ): Promise<AttachmentResponseDto> {
    return toAttachmentResponseDto(
      await this.messagesGrpcClient.confirmAttachment(
        {
          ticketId,
          messageId,
          objectPath: dto.objectPath,
          fileName: dto.fileName,
        },
        context,
      ),
    );
  }

  async listAttachments(
    ticketId: string,
    messageId: string,
    context: RequestContext,
  ): Promise<AttachmentResponseDto[]> {
    return toAttachmentResponseDtos(
      await this.messagesGrpcClient.listAttachments(
        ticketId,
        messageId,
        context,
      ),
    );
  }

  deleteAttachment(
    attachmentId: string,
    context: RequestContext,
  ): Promise<void> {
    return this.messagesGrpcClient.deleteAttachment(attachmentId, context);
  }

  /**
   * The AI-eligible attachments of one message, as bytes.
   *
   * Returned raw rather than through a DTO: `parts` carries file BYTES straight
   * into a `ChatRequest`, and a response DTO would exist only to copy them.
   */
  aiAttachments(
    messageId: string,
    context: RequestContext,
  ): Promise<GetAiAttachmentsResponse> {
    return this.messagesGrpcClient.aiAttachments(messageId, context);
  }

  /** The turns a streamed answer's prompt carries, oldest first. */
  async aiTranscript(
    ticketId: string,
    context: RequestContext,
  ): Promise<AiTranscriptTurn[]> {
    const { turns } = await this.messagesGrpcClient.aiTranscript(
      ticketId,
      context,
    );

    return turns;
  }

  async downloadAttachment(
    attachmentId: string,
    context: RequestContext,
  ): Promise<DownloadDocumentResponseDto> {
    return toDownloadDocumentResponseDto(
      await this.messagesGrpcClient.downloadAttachment(attachmentId, context),
    );
  }
}
