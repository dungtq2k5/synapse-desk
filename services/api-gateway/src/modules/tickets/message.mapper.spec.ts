import { BadGatewayException } from '@nestjs/common';
import { ALLOWED_ATTACHMENT_MIME_TYPES } from '@synapsedesk/contracts';
import {
  toProtoTimestamp,
  type AttachmentResponse,
} from '@synapsedesk/grpc-proto';
import { attachmentMimeType, toAttachmentResponseDto } from './message.mapper';

const attachment = (mimeType: string): AttachmentResponse => ({
  id: 'attachment-1',
  ticketId: 'ticket-1',
  fileName: 'invoice.pdf',
  fileUrl: 'tickets/ticket-1/invoice.pdf',
  fileSizeBytes: 1024,
  mimeType,
  createdAt: toProtoTimestamp(new Date('2026-12-19T09:12:00Z')),
});

describe('an attachment’s MIME type from ticket-service', () => {
  it.each(ALLOWED_ATTACHMENT_MIME_TYPES)(
    '**%s is served as it came**',
    (type) => {
      expect(toAttachmentResponseDto(attachment(type)).mimeType).toBe(type);
    },
  );

  it('**a type outside the allowed set is a 502 naming the field and the value**', () => {
    expect(() =>
      toAttachmentResponseDto(attachment('application/zip')),
    ).toThrow(
      new BadGatewayException(
        'A service sent "application/zip" for mimeType, which always has a value',
      ),
    );
  });

  it('**a confirmed upload’s content type is held to the same set**', () => {
    expect(attachmentMimeType('contentType', 'image/png')).toBe('image/png');
    expect(() => attachmentMimeType('contentType', 'text/html')).toThrow(
      /"text\/html" for contentType/,
    );
  });
});
