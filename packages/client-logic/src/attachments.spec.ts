import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from '@synapsedesk/contracts';
import {
  attachmentRoom,
  fileExtension,
  isAttachmentMimeType,
  MAX_EXTENSION_LENGTH,
  refusal,
  storedName,
  uploadRefusalReason,
  FILE_HINT,
  FILES_FULL_HINT,
  overSizeText,
} from './attachments';
import { ApiError } from '@synapsedesk/api-client';

describe('attachments', () => {
  const file = (type: string, size: number) => ({ type, size, name: 'a' });

  it('refuses a type off the allowlist, then a size over the cap', () => {
    expect(refusal(file('image/png', MAX_ATTACHMENT_BYTES))).toBeNull();
    expect(refusal(file('image/png', MAX_ATTACHMENT_BYTES + 1))).toBe(
      'too-large',
    );
    expect(refusal(file('application/x-msdownload', 10))).toBe('unsupported');
  });

  it('shortens a long name to the limit and keeps its extension', () => {
    const long = `${'x'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH)}.pdf`;
    const stored = storedName(long);
    expect(stored).toHaveLength(MAX_ATTACHMENT_FILE_NAME_LENGTH);
    expect(stored.endsWith('.pdf')).toBe(true);
    expect(storedName('report.pdf')).toBe('report.pdf');
  });

  it('cuts a name whose last dot starts no extension, never past the limit', () => {
    const dated = `Notes from 2026.10.12 meeting ${'about the allowance '.repeat(15)}`;
    expect(dated).toHaveLength(330);
    expect(storedName(dated)).toBe(
      dated.slice(0, MAX_ATTACHMENT_FILE_NAME_LENGTH),
    );

    const longTail = `${'x'.repeat(250)}.${'y'.repeat(MAX_EXTENSION_LENGTH)}`;
    expect(storedName(longTail)).toBe(
      longTail.slice(0, MAX_ATTACHMENT_FILE_NAME_LENGTH),
    );

    const spaced = `${'x'.repeat(300)}.v2 final`;
    expect(storedName(spaced)).toBe(
      spaced.slice(0, MAX_ATTACHMENT_FILE_NAME_LENGTH),
    );

    const noDotDistinctEnd = `${'a'.repeat(299)}b`;
    expect(storedName(noDotDistinctEnd)).toBe('a'.repeat(255));

    const noDot = 'z'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH + 40);
    expect(storedName(noDot)).toBe('z'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH));
  });

  it('keeps an extension up to its bound, and a name at the limit as it is', () => {
    const extension = `.${'e'.repeat(MAX_EXTENSION_LENGTH - 1)}`;
    const stored = storedName(`${'x'.repeat(300)}${extension}`);
    expect(stored).toHaveLength(MAX_ATTACHMENT_FILE_NAME_LENGTH);
    expect(stored.endsWith(extension)).toBe(true);

    const atLimit = `${'x'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH - 4)}.pdf`;
    expect(storedName(atLimit)).toBe(atLimit);
  });

  it('accepts every allowed type and nothing else', () => {
    for (const type of ALLOWED_ATTACHMENT_MIME_TYPES) {
      expect(isAttachmentMimeType(type)).toBe(true);
    }
    expect(isAttachmentMimeType('application/x-msdownload')).toBe(false);
    expect(isAttachmentMimeType('')).toBe(false);
  });

  it('leaves room up to the per-message cap, and none past it', () => {
    expect(attachmentRoom(0)).toBe(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(attachmentRoom(MAX_ATTACHMENTS_PER_MESSAGE)).toBe(0);
    expect(attachmentRoom(MAX_ATTACHMENTS_PER_MESSAGE + 1)).toBe(0);
  });

  it('reads an extension only after a dot that isn’t the first character', () => {
    expect(fileExtension('Deck.PDF')).toBe('pdf');
    expect(fileExtension('notes.2026.md')).toBe('md');
    expect(fileExtension('README')).toBe('');
    expect(fileExtension('.env')).toBe('');
    expect(fileExtension('notes.')).toBe('');
  });
});

describe('uploadRefusalReason', () => {
  const refused = (status: number, error: string) =>
    new ApiError(status, { success: false, statusCode: status, error });

  it.each([400, 404, 413, 422])(
    '**a %i is the server’s reason**, shown in place of “Upload failed.”',
    (status) => {
      expect(
        uploadRefusalReason(
          refused(status, 'File content does not match its declared type!'),
        ),
      ).toBe('File content does not match its declared type!');
    },
  );

  it.each([
    ['a 408 (no answer in time)', refused(408, 'Request timeout!')],
    ['a 429 (wait, then retry)', refused(429, 'Too many requests!')],
    ['a 500', refused(500, 'Internal server error!')],
    ['a 503', refused(503, 'File storage is currently unavailable!')],
    ['no answer at all', new TypeError('Failed to fetch')],
    ['the storage upload failing', new Error('Storage answered 403')],
    ['nothing', undefined],
    // ApiError's own message is "HTTP 400" here, which is no reason.
    ['a 400 with no body', new ApiError(400, null)],
    ['a 400 whose body says nothing', new ApiError(400, { success: false })],
  ])('**%s says nothing about the file**: null', (_, error) => {
    expect(uploadRefusalReason(error)).toBeNull();
  });
});

describe('what a file may be, in words', () => {
  it('names the limits as they are', () => {
    expect(FILE_HINT).toBe(
      'PDF, Word, Excel, images, CSV or text. Up to 5 files, 10 MB each.',
    );
    expect(FILES_FULL_HINT).toBe('5 of 5 files. Remove one to attach another.');
    expect(overSizeText(12 * 1024 * 1024)).toBe(
      '12.0 MB is over the 10 MB limit.',
    );
  });
});
