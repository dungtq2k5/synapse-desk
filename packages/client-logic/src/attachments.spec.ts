import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from '@synapsedesk/contracts';
import {
  attachmentRoom,
  MAX_EXTENSION_LENGTH,
  refusal,
  storedName,
} from './attachments';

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

  it('leaves room up to the per-message cap, and none past it', () => {
    expect(attachmentRoom(0)).toBe(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(attachmentRoom(MAX_ATTACHMENTS_PER_MESSAGE)).toBe(0);
    expect(attachmentRoom(MAX_ATTACHMENTS_PER_MESSAGE + 1)).toBe(0);
  });
});
