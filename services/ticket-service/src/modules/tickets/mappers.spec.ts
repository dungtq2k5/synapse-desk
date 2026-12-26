import {
  MessageAnswerStatus,
  ReassignmentReason,
  TicketPriority,
  TicketSource,
  TicketStatus,
} from '@synapsedesk/grpc-proto';
import type {
  MessageAttachment,
  Ticket,
  TicketMessage,
  TicketStatusChange,
} from '../../generated/prisma/client';
import {
  fromStoredCitations,
  toMessageResponse,
  toStoredCitations,
} from '../messages/message.mapper';
import { toAssignmentResponse } from '../assignments/assignment.mapper';
import {
  toTicketResponse,
  toTicketStatusChangeResponse,
} from './ticket.mapper';

const at = (iso: string) => ({ seconds: Date.parse(iso) / 1000, nanos: 0 });
const T1 = '2026-12-01T00:00:00Z';
const T2 = '2026-12-02T00:00:00Z';

const attachment = {
  id: 'f1',
  messageId: 'm1',
  fileName: 'a.png',
  fileUrl: 'organizations/o/a.png',
  fileSizeBytes: BigInt(1234),
  mimeType: 'image/png',
  createdAt: new Date(T1),
} as unknown as MessageAttachment;

describe('the ticket mappers', () => {
  it('**carries every field of a ticket**, its opening files under the ticket', () => {
    expect(
      toTicketResponse(
        {
          id: 't1',
          ticketNumber: BigInt(42),
          organizationId: 'o1',
          authorId: 'u1',
          source: 'CHAT',
          status: 'OPEN',
          priority: 'HIGH',
          title: 'Title',
          description: 'Body',
          currentAssigneeId: 'a1',
          currentDepartmentId: 'd1',
          escalatedAt: new Date(T1),
          resolvedAt: new Date(T2),
          createdAt: new Date(T1),
          updatedAt: new Date(T2),
          deletedAt: null,
          deletedById: null,
          openingAttachments: [{ ...attachment, messageId: null }],
        } as unknown as Ticket & { openingAttachments: MessageAttachment[] },
        3,
        new Date(T2),
      ),
    ).toEqual({
      id: 't1',
      ticketNumber: 42,
      organizationId: 'o1',
      authorId: 'u1',
      source: TicketSource.TICKET_SOURCE_CHAT,
      status: TicketStatus.TICKET_STATUS_OPEN,
      priority: TicketPriority.TICKET_PRIORITY_HIGH,
      title: 'Title',
      description: 'Body',
      currentAssigneeId: 'a1',
      currentDepartmentId: 'd1',
      escalatedAt: at(T1),
      resolvedAt: at(T2),
      unreadCount: 3,
      createdAt: at(T1),
      updatedAt: at(T2),
      deletedAt: undefined,
      deletedById: undefined,
      openingFilesDeletableUntil: at(T2),
      attachments: [
        {
          id: 'f1',
          messageId: undefined,
          ticketId: 't1',
          fileName: 'a.png',
          fileUrl: 'organizations/o/a.png',
          fileSizeBytes: 1234,
          mimeType: 'image/png',
          createdAt: at(T1),
        },
      ],
    });
  });

  it('defaults a ticket to no unread messages and no file window', () => {
    const response = toTicketResponse({
      id: 't1',
      ticketNumber: BigInt(1),
      currentAssigneeId: null,
      currentDepartmentId: null,
      openingAttachments: [],
      createdAt: new Date(T1),
      updatedAt: new Date(T1),
    } as unknown as Ticket & { openingAttachments: MessageAttachment[] });

    expect(response).toMatchObject({
      unreadCount: 0,
      openingFilesDeletableUntil: undefined,
      currentAssigneeId: undefined,
      currentDepartmentId: undefined,
    });
  });

  it('maps a status change, with no reason as no reason', () => {
    const row = {
      id: 's1',
      ticketId: 't1',
      fromStatus: 'OPEN',
      toStatus: 'RESOLVED',
      changedById: 'u1',
      reason: null,
      changedAt: new Date(T1),
      noticeId: null,
    } as unknown as TicketStatusChange;

    expect(toTicketStatusChangeResponse(row)).toEqual({
      id: 's1',
      ticketId: 't1',
      fromStatus: TicketStatus.TICKET_STATUS_OPEN,
      toStatus: TicketStatus.TICKET_STATUS_RESOLVED,
      changedById: 'u1',
      reason: undefined,
      changedAt: at(T1),
      noticeId: undefined,
    });
    expect(
      toTicketStatusChangeResponse({ ...row, reason: 'done' }).reason,
    ).toBe('done');
    expect(
      toTicketStatusChangeResponse({ ...row, noticeId: 'm1' }).noticeId,
    ).toBe('m1');
  });

  it('maps an assignment', () => {
    expect(
      toAssignmentResponse({
        id: 'as1',
        ticketId: 't1',
        assignedToId: 'a1',
        assignedById: 'u1',
        departmentId: 'd1',
        assignedAt: new Date(T1),
        unassignedAt: null,
        reason: 'ESCALATION',
        isCurrent: true,
        createdAt: new Date(T1),
      }),
    ).toEqual({
      id: 'as1',
      ticketId: 't1',
      assignedToId: 'a1',
      assignedById: 'u1',
      departmentId: 'd1',
      assignedAt: at(T1),
      unassignedAt: undefined,
      reason: ReassignmentReason.REASSIGNMENT_REASON_ESCALATION,
      isCurrent: true,
      createdAt: at(T1),
    });
  });
});

describe('the message mapper', () => {
  const citation = {
    chunkId: 'c1',
    documentId: 'd1',
    documentTitle: 'Handbook',
    pageNumber: 4,
    vectorPointId: 'v1',
  };

  it('**carries every field of a message**, its files and its citations', () => {
    expect(
      toMessageResponse({
        id: 'm1',
        ticketId: 't1',
        senderId: 'u1',
        content: 'Hi',
        isAiGenerated: true,
        isInternalNote: false,
        modelName: 'model',
        promptTokens: 10,
        completionTokens: 5,
        editedAt: new Date(T1),
        redactedAt: null,
        createdAt: new Date(T2),
        attachments: [attachment],
        excludedFromAiContext: true,
        answerStatus: 'DOC_ANSWER',
        citations: [citation],
      } as unknown as TicketMessage & { attachments: MessageAttachment[] }),
    ).toEqual({
      id: 'm1',
      ticketId: 't1',
      senderId: 'u1',
      content: 'Hi',
      isAiGenerated: true,
      isInternalNote: false,
      modelName: 'model',
      promptTokens: 10,
      completionTokens: 5,
      editedAt: at(T1),
      redactedAt: undefined,
      createdAt: at(T2),
      attachments: [
        expect.objectContaining({ id: 'f1', messageId: 'm1', ticketId: 't1' }),
      ],
      excludedFromAiContext: true,
      answerStatus: MessageAnswerStatus.MESSAGE_ANSWER_STATUS_DOC_ANSWER,
      citations: { items: [citation] },
    });
  });

  it('leaves a message’s absent optionals absent, never empty', () => {
    const response = toMessageResponse({
      id: 'm1',
      ticketId: 't1',
      senderId: null,
      modelName: null,
      promptTokens: null,
      completionTokens: null,
      createdAt: new Date(T1),
      citations: null,
    } as unknown as TicketMessage);

    expect(response).toMatchObject({
      senderId: undefined,
      modelName: undefined,
      promptTokens: undefined,
      completionTokens: undefined,
      attachments: [],
      citations: undefined,
    });
  });

  it('**stores citations with no page as null, and reads them back as absent**', () => {
    const stored = toStoredCitations([{ ...citation, pageNumber: undefined }]);

    expect(stored).toEqual([{ ...citation, pageNumber: null }]);
    expect(fromStoredCitations(stored, 'm1')).toEqual({
      items: [{ ...citation, pageNumber: undefined }],
    });
  });
});
