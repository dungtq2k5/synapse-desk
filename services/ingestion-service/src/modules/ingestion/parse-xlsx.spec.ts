import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_SHEET_ROWS,
} from '@synapsedesk/contracts';
import { DocumentParserService } from './document-parser.service';
import { OcrService } from './ocr.service';

/**
 * Workbook to markdown.
 *
 * A UNIT spec against real bytes: `parseXlsx` needs no database, no storage and
 * no tenant, and the two caps it enforces are the kind of arithmetic that is
 * cheapest to pin here. The e2e half — that an `.xlsx` reaches the model as text
 * and that a corrupt one stores NULL — lives with the rest of the attachment
 * pipeline.
 */
describe('Spreadsheet extraction (unit)', () => {
  const parser = new DocumentParserService(new OcrService());

  /**
   * A committed workbook from `test/fixtures/xlsx/` (README.md there says what
   * each one holds).
   */
  const fixture = (name: string): Buffer =>
    readFileSync(
      join(__dirname, '../../../test/fixtures/xlsx', `${name}.xlsx`),
    );

  const parse = async (bytes: Buffer): Promise<string[]> => {
    const parsed = await parser.parse(bytes, 'xlsx');

    return parsed.pages.map((page) => page.markdown);
  };

  /** The table lines of a single-sheet workbook, header and delimiter included. */
  const tableOf = async (name: string): Promise<string[]> => {
    const [markdown] = await parse(fixture(name));
    return markdown.split('\n').filter((line) => line.startsWith('|'));
  };

  it('1. **every sheet arrives, each under its own heading**', async () => {
    // The join in `AttachmentExtractorService` does no format-specific work, so
    // the heading has to come from here or the sheets run together into one
    // undifferentiated table and the model cannot tell which figure came from
    // which sheet.
    const bytes = fixture('two-sheets');

    const pages = await parse(bytes);

    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain('## Sheet: Q1 Revenue');
    expect(pages[1]).toContain('## Sheet: Notes');
    expect(pages[1]).toContain('second sheet present');
  });

  it('**1b. and the sheets keep their ORDER**', async () => {
    // A workbook's sheet order is authored, and a citation-free extraction is
    // read top to bottom — "the first table" has to mean the first sheet.
    const bytes = fixture('three-sheets');

    const pages = await parse(bytes);

    expect(pages.map((page) => page.split('\n')[0])).toEqual([
      '## Sheet: First',
      '## Sheet: Second',
      '## Sheet: Third',
    ]);
  });

  it('**3b. the header row has NO leading empty column**', async () => {
    // Spreadsheet columns are 1-based, and a reader that hands back
    // `[null, 'Region', …]` for them makes the obvious join produce
    // `|  | Region | Actual | Plan |`.
    //
    // **This looks cosmetic and is not.** That is a VALID markdown table — it
    // renders, it passes every eyeball check, and it passes any assertion that
    // only counts rows. The model then reads a column that does not exist, in
    // every row of every sheet, and nothing anywhere reports it.
    const bytes = fixture('region');

    const [markdown] = await parse(bytes);
    const lines = markdown.split('\n').filter((line) => line.startsWith('|'));

    expect(lines[0]).toBe('| Region | Actual | Plan |');
    expect(lines[1]).toBe('| --- | --- | --- |');
    expect(lines[2]).toBe('| APAC | 1240 | 1100 |');
  });

  it('**3c. …and the GFM delimiter row is present, or it is not a table at all**', async () => {
    // Without the delimiter the block is paragraph text. The same failure
    // `markFirstTableRowAsHeader` exists to prevent on the DOCX path, arrived at
    // from the other direction.
    const bytes = fixture('region');

    const [markdown] = await parse(bytes);

    expect(markdown).toContain('| --- | --- |');
  });

  it('2. **a sheet past the row cap is cut AND says so**', async () => {
    // The marker is for the MODEL. A table that simply stops is
    // indistinguishable from one that ended, and it will answer confidently
    // from the part it can see.
    const bytes = fixture('tall-700');

    const [markdown] = await parse(bytes);
    const rows = markdown
      .split('\n')
      .filter((line) => line.startsWith('| row-'));

    // The header consumes one of the capped rows, so 499 data rows survive.
    expect(rows).toHaveLength(MAX_SHEET_ROWS - 1);
    expect(markdown).toContain(`row-${MAX_SHEET_ROWS - 1}`);
    expect(markdown).not.toContain(`| row-${MAX_SHEET_ROWS} |`);
    // The REAL height, not the capped one. Reporting "500 of 500" would be a
    // truncation notice saying nothing was truncated.
    expect(markdown).toContain(
      `of ${(MAX_SHEET_ROWS + 201).toLocaleString('en-US')} rows shown`,
    );
  });

  it('**2b. and a sheet INSIDE the cap carries no marker at all**', async () => {
    // The other half. Test 2 alone stays green for an implementation that
    // stamps the marker unconditionally, which would tell the model that every
    // spreadsheet it ever sees is incomplete.
    const bytes = fixture('tall-10');

    const [markdown] = await parse(bytes);

    expect(markdown).not.toContain('Truncated');
  });

  it('**3a. a CAPPED sheet does not swallow the sheets after it**', async () => {
    // §4's "every sheet is represented", which is the property the row cap is
    // most likely to break: stop iterating at the cap in the wrong place and
    // the workbook ends there, leaving one truncated sheet and nothing else —
    // strictly worse than reading everything.
    //
    // Through the real parser, so it pins OUR loop: a `return` instead of the
    // per-sheet counter would go red here and nowhere else.
    const bytes = fixture('capped-then-more');

    const pages = await parse(bytes);

    expect(pages).toHaveLength(2);
    expect(pages[1]).toContain('## Sheet: Afterwards');
    expect(pages[1]).toContain('still here');
  });

  it('**a formula cell extracts its RESULT, never its formula**', async () => {
    // The file stores both. The result is what a reader wants and what the
    // model can use; `=SUM(B1:B1)` is noise in a table cell.
    const bytes = fixture('formula');

    const [markdown] = await parser
      .parse(bytes, 'xlsx')
      .then((parsed) => parsed.pages.map((page) => page.markdown));

    expect(markdown).toContain('| Total | 42 |');
    expect(markdown).not.toContain('SUM');
  });

  it('**4. a RICH TEXT cell extracts its text, not an empty column**', async () => {
    // A cell with mixed inline formatting is stored as runs, not one string.
    //
    // **Losing it is invisible by construction.** Rich text is routinely the header row, the
    // markdown still renders as a valid table, and the column count is
    // unchanged — so the phantom-column test cannot see it either. The only
    // symptom is a blank column the model reads as absent data.
    const bytes = fixture('rich-text');

    const [markdown] = await parse(bytes);

    expect(markdown).toContain('| rich | BOLD tail |');
  });

  it('**5. an ERROR cell (`#DIV/0!`) reads as empty**', async () => {
    // An error value is no useful text for a reader or an answer. Here the
    // empty cell is the last one, so it ends the row.
    expect(await tableOf('error')).toEqual([
      '| label | value |',
      '| --- | --- |',
      '| broken |',
    ]);
  });

  it('**7. a DATE renders as a fixed ISO string, not the host timezone**', async () => {
    // `String(date)` goes through the host's locale and timezone — measured as `Mon Mar 02 2026 07:00:00 GMT+0700 (Indochina Time)` — so the
    // same workbook would extract differently on two machines, and a stored
    // extraction would depend on which worker happened to parse it.
    //
    // **The assertion is on the exact string, not on a pattern**, because a
    // pattern loose enough to accept both forms accepts the bug.
    const bytes = fixture('date');

    const [markdown] = await parse(bytes);

    expect(markdown).toContain('| invoice | 2026-03-02T00:00:00.000Z |');
    // Nothing locale-shaped survived: no weekday name, no offset.
    expect(markdown).not.toMatch(/GMT|Mon |Tue |Wed /);
  });

  it('**6. a BLANK middle column keeps every column after it in place**', async () => {
    // A reader that skips empty cells yields two values against a
    // three-column header.
    //
    // Same bug class as the phantom leading column and the unescaped pipe,
    // arriving from a third direction: the table still parses, one row silently
    // disagrees with its header, and the model reads `right` as B.
    const bytes = fixture('blank-middle');

    const [markdown] = await parse(bytes);
    const data = markdown
      .split('\n')
      .filter((line) => line.startsWith('|'))
      .at(-1);

    expect(data).toBe('| left |  | right |');
  });

  it('**a pipe inside a cell does not shift the columns after it**', async () => {
    // An unescaped `|` ends the cell early and moves every column after it, for
    // that row only — so the table still parses and one row silently disagrees
    // with the header.
    const bytes = fixture('pipe');

    const [markdown] = await parse(bytes);
    const data = markdown
      .split('\n')
      .filter((line) => line.startsWith('|'))
      .at(-1);

    expect(data).toBe('| left \\| right | kept |');
  });

  it('**an empty workbook parses to no pages rather than to an empty table**', async () => {
    // `''` means "a parser ran and the file had no text", which the extraction
    // contract keeps distinct from NULL. A sheet with no rows must not become
    // a heading over an empty table — that reads as content.
    const bytes = fixture('empty-sheet-only');

    const pages = await parse(bytes);

    expect(pages).toEqual([]);
  });

  it('**a workbook has no PAGES, so nothing can be reported missing**', async () => {
    // `pageCount: 0` is what makes `reportMissingPages` return early. A sheet is
    // not a page that could go missing, and counting sheets there would flag
    // every workbook as incomplete.
    const parsed = await parser.parse(fixture('three-sheets'), 'xlsx');

    expect(parsed.pageCount).toBe(0);
    expect(parsed.failedPages).toEqual([]);
  });

  it('**the row cap alone cannot exceed the CHARACTER budget for one sheet**', async () => {
    // Sanity on the two caps together: 500 rows of ordinary width sit far
    // inside the character budget, which is what makes tests 2 and 4 separable
    // — a fixture that tripped both would prove neither.
    const bytes = fixture('tall-700');

    const [markdown] = await parse(bytes);

    expect(markdown.length).toBeLessThan(MAX_EXTRACTED_TEXT_CHARS);
  });
  // ------------------------------------------- the rest of the output contract
  //
  // Each pins today's rendering on its own committed fixture, so a new reader
  // has to read the same files into the same text.

  it('**a hyperlink extracts its text, not its address**', async () => {
    expect(await tableOf('hyperlink')).toEqual([
      '| label | link |',
      '| --- | --- |',
      '| site | SynapseDesk |',
    ]);
  });

  it('**a newline inside a cell becomes a space, so the row stays one line**', async () => {
    expect(await tableOf('newline')).toEqual([
      '| A | B |',
      '| --- | --- |',
      '| line one line two | kept |',
    ]);
  });

  it("**a cell's leading and trailing spaces are kept**", async () => {
    // The reader trims text by default; `trim: false` keeps the cell as written.
    expect(await tableOf('padded')).toEqual([
      '| A | B |',
      '| --- | --- |',
      '|   padded   | kept |',
    ]);
  });

  it('**a date keeps its time of day, in UTC**', async () => {
    expect(await tableOf('date')).toContain(
      '| shipped | 2026-03-02T07:30:00.000Z |',
    );
  });

  it('**an empty sheet makes no page, and the next sheet keeps its index**', async () => {
    const parsed = await parser.parse(fixture('empty-sheet-between'), 'xlsx');

    expect(
      parsed.pages.map((page) => [
        page.pageNumber,
        page.markdown.split('\n')[0],
      ]),
    ).toEqual([
      [1, '## Sheet: Alpha'],
      [3, '## Sheet: Gamma'],
    ]);
  });

  it('**a wholly empty row is dropped**', async () => {
    expect(await tableOf('empty-row')).toEqual([
      '| A | B |',
      '| --- | --- |',
      '| before | 1 |',
      '| after | 2 |',
    ]);
  });

  it('**a row is as wide as its last cell: trailing blanks end it, leading ones stay**', async () => {
    // The delimiter row is the header's width; a shorter row is not padded.
    expect(await tableOf('row-width')).toEqual([
      '| A | B | C | D |',
      '| --- | --- | --- | --- |',
      '| only A |',
      '|  |  | starts at C |',
    ]);
  });

  it('**a number renders as its value, not its format**', async () => {
    expect(await tableOf('number-formats')).toEqual([
      '| kind | value |',
      '| --- | --- |',
      '| percent | 0.25 |',
      '| currency | 1234.5 |',
      '| float | 0.30000000000000004 |',
      '| integer | 1234567 |',
    ]);
  });

  it('**a boolean renders `true` or `false`**', async () => {
    expect(await tableOf('booleans')).toEqual([
      '| flag | value |',
      '| --- | --- |',
      '| yes | true |',
      '| no | false |',
    ]);
  });

  it('**a merged range reads its text once, in its first cell**', async () => {
    // The cells it covers read as empty, so the text isn't repeated in a chunk.
    expect(await tableOf('merged')).toEqual([
      '| A | B | C |',
      '| --- | --- | --- |',
      '| spans two |  | after |',
    ]);
  });

  it('**a formula with no cached result reads as empty, so its row is dropped**', async () => {
    expect(await tableOf('formula-no-result')).toEqual([
      '| Label | Value |',
      '| --- | --- |',
    ]);
  });

  it("**the marker's total counts the rows with content, not the empty ones**", async () => {
    // 601 rows written, every 12th left empty: 551 with content.
    const [markdown] = await parse(fixture('tall-with-gaps'));

    expect(markdown).toContain('> [Truncated: 500 of 551 rows shown]');
  });

  it('**a workbook saved by LibreOffice reads the same way** (shared strings, styles, real dates, a merge, rich text)', async () => {
    // Written from `libreoffice.fods` by `soffice --convert-to xlsx`, so it is
    // a real spreadsheet program's file rather than a library's.
    expect(await parse(fixture('libreoffice'))).toEqual([
      [
        '## Sheet: Orders',
        '',
        '| Item | Qty | Price | Total | Ordered |',
        '| --- | --- | --- | --- | --- |',
        '| Desk | 2 | 450 | 900 | 2026-03-02T00:00:00.000Z |',
        '| Chair | 4 | 120 | 480 | 2026-03-03T00:00:00.000Z |',
        '| Desk | 1 | 450 | 450 | 2026-03-04T00:00:00.000Z |',
        '| Shipping, all orders |  |  | 35 |',
        '| Note: desks ship in a week |',
      ].join('\n'),
      ['## Sheet: Notes', '', '| Desk | Desk |', '| --- | --- |'].join('\n'),
    ]);
  });
});
