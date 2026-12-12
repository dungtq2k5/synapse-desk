import { status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import {
  CHARACTER_TRUNCATION_MARKER,
  MAX_EXTRACTED_TEXT_CHARS as MAX,
  sectionTruncationMarker,
} from '@synapsedesk/contracts';
import { AttachmentExtractorService } from './attachment-extractor.service';
import { OfficeFileTooLarge } from './office-zip';

const DOCX =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const HEADROOM = 120;

describe('AttachmentExtractorService', () => {
  const build = (parse: jest.Mock) => {
    const downloadObject = jest.fn().mockResolvedValue(Buffer.from('bytes'));
    const extractor = new AttachmentExtractorService(
      { parse } as never,
      { downloadObject } as never,
    );
    return { extractor, downloadObject };
  };
  const pagesOf = (...pages: string[]) =>
    jest
      .fn()
      .mockResolvedValue({ pages: pages.map((markdown) => ({ markdown })) });
  afterEach(() => jest.restoreAllMocks());

  it('**refuses a type no parser reads, before downloading**', async () => {
    const { extractor, downloadObject } = build(pagesOf('x'));

    await expect(
      extractor.extract('o/p', 'image/gif', 'org-1'),
    ).rejects.toMatchObject({
      error: {
        code: status.INVALID_ARGUMENT,
        message: "No parser for 'image/gif'",
      },
    });
    expect(downloadObject).not.toHaveBeenCalled();
  });

  it('**downloads in the tenant, parses by extension, and joins the pages by a blank line**', async () => {
    const parse = pagesOf('One', 'Two');
    const { extractor, downloadObject } = build(parse);

    await expect(extractor.extract('o/p', DOCX, 'org-1')).resolves.toEqual({
      markdown: 'One\n\nTwo',
      truncated: false,
    });
    expect(downloadObject).toHaveBeenCalledWith('o/p', 'org-1');
    expect(parse).toHaveBeenCalledWith(Buffer.from('bytes'), 'docx');
  });

  it('**text exactly at the cap is whole**', async () => {
    const { extractor } = build(
      pagesOf('a'.repeat(MAX - 2 - 10), 'b'.repeat(10)),
    );

    await expect(
      extractor.extract('o/p', DOCX, 'org-1'),
    ).resolves.toMatchObject({
      truncated: false,
    });
  });

  it('**past the cap, whole sections are kept up to the cap less the marker’s room**, counting separators', async () => {
    const budget = MAX - HEADROOM;
    // The first two fit exactly with their separator; the third does not.
    const first = 'a'.repeat(budget - 2 - 10);
    const second = 'b'.repeat(10);
    const { extractor } = build(pagesOf(first, second, 'c'.repeat(MAX)));

    await expect(extractor.extract('o/p', DOCX, 'org-1')).resolves.toEqual({
      markdown: `${first}\n\n${second}${sectionTruncationMarker(2, 3)}`,
      truncated: true,
    });
  });

  it('**a section one character past the budget is left out**', async () => {
    const budget = MAX - HEADROOM;
    const first = 'a'.repeat(budget - 2 - 10);
    const { extractor } = build(
      pagesOf(first, 'b'.repeat(11), 'c'.repeat(MAX)),
    );

    await expect(extractor.extract('o/p', DOCX, 'org-1')).resolves.toEqual({
      markdown: `${first}${sectionTruncationMarker(1, 3)}`,
      truncated: true,
    });
  });

  it('**a first section past the budget is cut by characters, to the cap exactly**', async () => {
    const { extractor } = build(pagesOf('a'.repeat(MAX + 50)));

    const { markdown, truncated } = await extractor.extract(
      'o/p',
      DOCX,
      'org-1',
    );

    expect(truncated).toBe(true);
    expect(markdown).toHaveLength(MAX);
    expect(markdown.endsWith(CHARACTER_TRUNCATION_MARKER)).toBe(true);
  });

  it('**an Office file too large to open is INVALID_ARGUMENT with its reason**', async () => {
    const { extractor } = build(
      jest.fn().mockRejectedValue(new OfficeFileTooLarge('9 files inside')),
    );

    await expect(extractor.extract('o/p', DOCX, 'org-1')).rejects.toMatchObject(
      {
        error: {
          code: status.INVALID_ARGUMENT,
          message: new OfficeFileTooLarge('9 files inside').message,
        },
      },
    );
  });

  it('**any other parse failure is INTERNAL naming the type, warned with the path**', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    const { extractor } = build(
      jest.fn().mockRejectedValue(new Error('bad xml')),
    );

    await expect(extractor.extract('o/p', DOCX, 'org-1')).rejects.toMatchObject(
      {
        error: {
          code: status.INTERNAL,
          message: `Could not extract text from this ${DOCX} attachment`,
        },
      },
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`Could not extract 'o/p' (${DOCX}): bad xml`),
    );
  });
});
