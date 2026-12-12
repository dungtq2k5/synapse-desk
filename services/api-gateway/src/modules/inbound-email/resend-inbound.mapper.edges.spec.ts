import { MAX_ATTACHMENT_FILE_NAME_LENGTH } from '@synapsedesk/contracts';
import { MAX_INBOUND_BODY_LENGTH } from '../../common/config/dto.config';
import { toMappedInboundEmail } from './resend-inbound.mapper';
import { stripQuotedReply, toStoredBody } from './quoted-reply';

const TENANT = 'support@acme.test';
const DOMAIN = 'acme.test';
const event = (data: object = {}) =>
  ({
    type: 'email.received',
    created_at: '2026-10-30T10:00:00.000Z',
    data: { email_id: 'e-1', received_for: [TENANT], ...data },
  }) as never;
const email = (overrides: object = {}) =>
  ({
    id: 'e-1',
    from: 'Ada <ada@example.com>',
    to: [TENANT],
    subject: 'Printer jam',
    text: 'Hello',
    html: null,
    headers: {},
    received_for: [TENANT],
    attachments: [],
    ...overrides,
  }) as never;
const map = (overrides: object = {}, data: object = {}) =>
  toMappedInboundEmail(event(data), email(overrides), DOMAIN).fields;

describe('the Resend mapper: edges', () => {
  it('**reads the recipients from the event when the email has none**, and has none without either', () => {
    expect(map({ received_for: undefined }).to).toBe(TENANT);
    expect(
      map({ received_for: undefined }, { received_for: undefined }).to,
    ).toBe('');
  });

  it('**keeps the subject, or empty when there is none**', () => {
    expect(map().subject).toBe('Printer jam');
    expect(map({ subject: null }).subject).toBe('');
  });

  it('**a sender’s display name is what precedes the address, unquoted only when wholly quoted**', () => {
    expect(map({ from: '"Ada" <ada@example.com>' }).fromName).toBe('Ada');
    expect(map({ from: 'x "Ada" <ada@example.com>' }).fromName).toBe('x "Ada"');
    expect(map({ from: '"Ada" x <ada@example.com>' }).fromName).toBe('"Ada" x');
    expect('fromName' in map({ from: '<ada@example.com>' })).toBe(false);
    expect('fromName' in map({ from: 'ada@example.com' })).toBe(false);
  });

  it('**a header that isn’t there is no key at all**', () => {
    const fields = map();

    expect('inReplyTo' in fields).toBe(false);
    expect('date' in fields).toBe(false);
    expect(map({ headers: { 'In-Reply-To': ' <a@x> ' } }).inReplyTo).toBe(
      '<a@x>',
    );
  });

  it.each([
    ['𐀀', 'the lowest pair'],
    ['􏿿', 'the highest pair'],
  ])(
    '**a body cut at the cap never splits a surrogate pair** (%s, %s)',
    (pair) => {
      const body = `${'a'.repeat(MAX_INBOUND_BODY_LENGTH - 1)}${pair}tail`;

      const { text, bodyTruncated } = map({ text: body });

      expect(bodyTruncated).toBe(true);
      expect(text).toBe('a'.repeat(MAX_INBOUND_BODY_LENGTH - 1));
    },
  );

  it('a body cut where no pair is split keeps the full cap', () => {
    expect(
      map({ text: 'a'.repeat(MAX_INBOUND_BODY_LENGTH + 5) }).text,
    ).toHaveLength(MAX_INBOUND_BODY_LENGTH);
  });

  it('**an attachment of one byte, or with a name exactly at the limit, is kept; past the limit it is dropped, named short**', () => {
    const attachment = (overrides: object) => ({
      id: 'a-1',
      filename: 'a.pdf',
      content_type: 'application/pdf; name="a.pdf"',
      size: 1,
      content_disposition: 'attachment',
      ...overrides,
    });
    const atLimit = `${'n'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH - 4)}.pdf`;
    const pastLimit = `${'n'.repeat(MAX_ATTACHMENT_FILE_NAME_LENGTH - 3)}.pdf`;

    const fields = map({
      attachments: [
        attachment({ id: 'one-byte' }),
        attachment({ id: 'at-limit', filename: atLimit }),
        attachment({ id: 'past-limit', filename: pastLimit }),
        attachment({ id: 'inline-no-cid', content_disposition: 'inline' }),
        attachment({
          id: 'inline-cid',
          content_disposition: 'inline',
          content_id: 'cid-1',
        }),
      ],
    }) as unknown as {
      remoteAttachments: { id: string; mimeType: string }[];
      droppedAttachments: string[];
    };

    expect(fields.remoteAttachments.map((a) => a.id)).toEqual([
      'one-byte',
      'at-limit',
      'inline-no-cid',
    ]);
    expect(fields.remoteAttachments[0].mimeType).toBe('application/pdf');
    expect(fields.droppedAttachments).toEqual([
      `${pastLimit.slice(0, MAX_ATTACHMENT_FILE_NAME_LENGTH - 1)}…`,
      'a.pdf',
    ]);
  });
});

describe('the quoted-reply stripper: separators', () => {
  it('**an Outlook or forwarded separator cuts only on a line of its own**', () => {
    for (const separator of [
      '-----Original Message-----',
      '---------- Forwarded message ---------',
    ]) {
      expect(stripQuotedReply(`Reply\n${separator}  \nold`)).toBe('Reply');
      expect(stripQuotedReply(`Reply see ${separator} below\nmore`)).toBe(
        `Reply see ${separator} below\nmore`,
      );
      expect(stripQuotedReply(`Reply\n${separator} said hi\nmore`)).toBe(
        `Reply\n${separator} said hi\nmore`,
      );
    }
  });

  it('**an underscore rule cuts only on a line of its own**', () => {
    expect(stripQuotedReply('Reply\n_____\nold')).toBe('Reply');
    expect(stripQuotedReply('Reply\n_____ not a rule\nmore')).toBe(
      'Reply\n_____ not a rule\nmore',
    );
    expect(stripQuotedReply('Reply x_____\nmore')).toBe('Reply x_____\nmore');
  });

  it('**an HTML body is stored without its quoted thread**', () => {
    expect(
      toStoredBody(
        null,
        '<p>New answer</p><blockquote><p>Old question</p></blockquote>',
      ),
    ).toBe('New answer');
  });
});
