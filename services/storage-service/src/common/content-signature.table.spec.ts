import { isValidatedMimeType, matchesDeclaredType } from './content-signature';

/** The signature table, one type at a time: its own bytes, and a near miss. */
describe('content signatures, by type', () => {
  const bytes = (...values: number[]) =>
    Buffer.from([...values, ...new Array<number>(16).fill(0)]);
  const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0);
  const PDF = Buffer.from('%PDF-1.7\n', 'latin1');
  const DOC = bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
  const ZIP = bytes(0x50, 0x4b, 0x03, 0x04);
  const WEBP = Buffer.concat([
    Buffer.from('RIFF', 'latin1'),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from('WEBP', 'latin1'),
  ]);
  const DOCX =
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  it.each([
    ['image/png', PNG],
    ['image/jpeg', JPEG],
    ['image/webp', WEBP],
    ['application/pdf', PDF],
    ['application/msword', DOC],
    [DOCX, ZIP],
  ])('**accepts %s by its own signature**', (type, head) => {
    expect(matchesDeclaredType(head, type)).toBe(true);
  });

  it.each([
    ['image/png', bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b)],
    ['image/jpeg', bytes(0xff, 0xd8, 0xfe)],
    ['image/webp', Buffer.from('RIFF\0\0\0\0WEBQ', 'latin1')],
    ['image/webp', Buffer.from('RIFX\0\0\0\0WEBP', 'latin1')],
    ['image/webp', Buffer.from('RIFF\0\0\0\0WEB', 'latin1')],
    ['application/pdf', Buffer.from('%PDF1.7', 'latin1')],
    [
      'application/msword',
      bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe0),
    ],
    [DOCX, bytes(0x50, 0x4b, 0x03, 0x05)],
  ])('**refuses %s whose signature is one step off**', (type, head) => {
    expect(matchesDeclaredType(head, type)).toBe(false);
  });

  it('accepts a head exactly as long as the signature', () => {
    expect(
      matchesDeclaredType(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        'image/png',
      ),
    ).toBe(true);
  });

  it('refuses a head shorter than the signature', () => {
    expect(
      matchesDeclaredType(Buffer.from([0x89, 0x50, 0x4e]), 'image/png'),
    ).toBe(false);
    expect(matchesDeclaredType(Buffer.from([0xff, 0xd8]), 'image/jpeg')).toBe(
      false,
    );
  });

  it('reads the declared type without its parameters, in any case', () => {
    expect(matchesDeclaredType(PNG, ' Image/PNG ; charset=binary')).toBe(true);
    expect(matchesDeclaredType(PDF, 'APPLICATION/PDF')).toBe(true);
  });

  describe('text types', () => {
    const TEXTS = [
      'text/plain',
      'text/markdown',
      'text/csv',
      'application/json',
    ];

    it.each(TEXTS)('**accepts UTF-8 text as %s**', (type) => {
      expect(
        matchesDeclaredType(Buffer.from('a,b\nCafé ☕\n', 'utf8'), type),
      ).toBe(true);
    });

    it('**refuses a NUL byte**, which text does not carry', () => {
      expect(
        matchesDeclaredType(Buffer.from('ab\0cd', 'latin1'), 'text/plain'),
      ).toBe(false);
    });

    it('**refuses bytes that are not UTF-8**', () => {
      expect(
        matchesDeclaredType(Buffer.from([0x61, 0xff, 0x62]), 'text/csv'),
      ).toBe(false);
    });

    it('accepts a character the head cut in half at its end', () => {
      // The first bytes of a longer file: '☕' is three bytes, and the head
      // ends after two of them.
      const cut = Buffer.from('ok ☕', 'utf8').subarray(0, 5);

      expect(matchesDeclaredType(cut, 'text/plain')).toBe(true);
    });
  });

  it('knows exactly the types it has a matcher for', () => {
    expect(isValidatedMimeType('image/png')).toBe(true);
    expect(isValidatedMimeType('image/gif')).toBe(false);
    expect(isValidatedMimeType('toString')).toBe(false);
  });

  describe('the HEIF family', () => {
    /** An `ftyp` box declaring `size`, then the brands that follow it. */
    const box = (size: number, major: string, compatible: string[] = []) =>
      Buffer.concat([
        Buffer.from([
          (size >> 24) & 0xff,
          (size >> 16) & 0xff,
          (size >> 8) & 0xff,
          size & 0xff,
        ]),
        Buffer.from('ftyp', 'latin1'),
        Buffer.from(major, 'latin1'),
        Buffer.from([0, 0, 0, 0]),
        Buffer.from(compatible.join(''), 'latin1'),
      ]);

    it.each([
      'heic',
      'heix',
      'hevc',
      'hevx',
      'heim',
      'heis',
      'hevm',
      'hevs',
      'mif1',
      'mif2',
      'msf1',
    ])('**accepts a major brand of %s**', (brand) => {
      expect(matchesDeclaredType(box(16, brand), 'image/heic')).toBe(true);
    });

    it('**refuses AVIF’s sequence brand too**, however its compatible list reads', () => {
      expect(matchesDeclaredType(box(20, 'avis', ['heic']), 'image/heif')).toBe(
        false,
      );
    });

    it('**reads compatible brands only inside the box’s declared size**', () => {
      // The box says 16 bytes, so `heic` after it is the next box's bytes.
      expect(matchesDeclaredType(box(16, 'isom', ['heic']), 'image/heic')).toBe(
        false,
      );
      expect(matchesDeclaredType(box(20, 'isom', ['heic']), 'image/heic')).toBe(
        true,
      );
    });

    it('reads to the end of the head when the declared size is too small to mean anything', () => {
      // ISO-BMFF sizes 0 and 1 mean "to the end" and "a 64-bit size follows".
      expect(matchesDeclaredType(box(0, 'isom', ['heic']), 'image/heic')).toBe(
        true,
      );
      expect(matchesDeclaredType(box(1, 'isom', ['heic']), 'image/heic')).toBe(
        true,
      );
    });

    it('accepts a box exactly as long as size, type and major brand', () => {
      expect(
        matchesDeclaredType(box(12, 'heic').subarray(0, 12), 'image/heic'),
      ).toBe(true);
    });

    it('refuses a box that is not ftyp', () => {
      const moov = box(16, 'heic');
      moov.write('moov', 4, 'latin1');
      expect(matchesDeclaredType(moov, 'image/heic')).toBe(false);
    });
  });
});
