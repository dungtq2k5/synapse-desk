import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILE_NAME_LENGTH,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from '@synapsedesk/contracts';
import { attachmentRoom, refusal, storedName } from './attachments';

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

  it('leaves room up to the per-message cap, and none past it', () => {
    expect(attachmentRoom(0)).toBe(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(attachmentRoom(MAX_ATTACHMENTS_PER_MESSAGE)).toBe(0);
    expect(attachmentRoom(MAX_ATTACHMENTS_PER_MESSAGE + 1)).toBe(0);
  });
});
