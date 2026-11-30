/**
 * Writes the `.xlsx` fixtures in this directory with `exceljs` 4.4.0:
 *
 *   node test/fixtures/xlsx/generate.cjs
 *
 * The files are committed; README.md says what each holds. The output is not
 * byte-stable (exceljs stamps the zip entries), so rerun only to change a
 * fixture. `libreoffice.xlsx` is not written here (see README.md).
 */
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');

const MAX_SHEET_ROWS = 500;

/** `count` data rows under a fixed header: `row-1`, `row-2`, … */
const tall = (count) => [
  ['Region', 'Actual', 'Plan'],
  ...Array.from({ length: count }, (_, index) => [
    `row-${index + 1}`,
    index + 1,
    (index + 1) * 2,
  ]),
];

/** name -> a function that fills a fresh workbook. */
const FIXTURES = {
  'two-sheets': (wb) => {
    wb.addWorksheet('Q1 Revenue').addRows([
      ['Region', 'Actual'],
      ['APAC', 1240],
    ]);
    wb.addWorksheet('Notes').addRows([['Note'], ['second sheet present']]);
  },
  'three-sheets': (wb) => {
    wb.addWorksheet('First').addRows([['a'], ['1']]);
    wb.addWorksheet('Second').addRows([['b'], ['2']]);
    wb.addWorksheet('Third').addRows([['c'], ['3']]);
  },
  region: (wb) => {
    wb.addWorksheet('S').addRows([
      ['Region', 'Actual', 'Plan'],
      ['APAC', 1240, 1100],
    ]);
  },
  'tall-700': (wb) =>
    wb.addWorksheet('Big').addRows(tall(MAX_SHEET_ROWS + 200)),
  'tall-10': (wb) => wb.addWorksheet('Small').addRows(tall(10)),
  // Every 12th row left empty: the marker's total counts the rows with content.
  'tall-with-gaps': (wb) => {
    const sheet = wb.addWorksheet('Gaps');
    for (const [index, row] of tall(MAX_SHEET_ROWS + 100).entries()) {
      sheet.addRow(index > 0 && index % 12 === 0 ? [] : row);
    }
  },
  'tall-3000': (wb) => wb.addWorksheet('Huge').addRows(tall(3000)),
  'capped-then-more': (wb) => {
    wb.addWorksheet('Huge').addRows(tall(MAX_SHEET_ROWS + 500));
    wb.addWorksheet('Afterwards').addRows([['Note'], ['still here']]);
  },
  formula: (wb) => {
    const sheet = wb.addWorksheet('Calc');
    sheet.addRow(['Label', 'Value']);
    sheet.addRow(['Total', null]).getCell(2).value = {
      formula: 'SUM(B1:B1)',
      result: 42,
    };
  },
  'formula-no-result': (wb) => {
    const sheet = wb.addWorksheet('Calc');
    sheet.addRow(['Label', 'Value']);
    sheet.addRow([{ formula: '1+1' }]);
  },
  'rich-text': (wb) => {
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['plain', 'header']);
    sheet.addRow(['rich', null]).getCell(2).value = {
      richText: [{ text: 'BOLD' }, { text: ' tail' }],
    };
  },
  error: (wb) => {
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['label', 'value']);
    sheet.addRow(['broken', null]).getCell(2).value = { error: '#DIV/0!' };
  },
  date: (wb) => {
    wb.addWorksheet('S').addRows([
      ['label', 'when'],
      ['invoice', new Date('2026-03-02T00:00:00.000Z')],
      ['shipped', new Date('2026-03-02T07:30:00.000Z')],
    ]);
  },
  'blank-middle': (wb) =>
    wb.addWorksheet('S').addRows([
      ['A', 'B', 'C'],
      ['left', null, 'right'],
    ]),
  pipe: (wb) =>
    wb.addWorksheet('S').addRows([
      ['A', 'B'],
      ['left | right', 'kept'],
    ]),
  newline: (wb) =>
    wb.addWorksheet('S').addRows([
      ['A', 'B'],
      ['line one\nline two', 'kept'],
    ]),
  hyperlink: (wb) => {
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['label', 'link']);
    sheet.addRow(['site', null]).getCell(2).value = {
      text: 'SynapseDesk',
      hyperlink: 'https://example.com',
    };
  },
  'empty-sheet-only': (wb) => wb.addWorksheet('Blank'),
  'empty-sheet-between': (wb) => {
    wb.addWorksheet('Alpha').addRows([['a'], ['1']]);
    wb.addWorksheet('Empty');
    wb.addWorksheet('Gamma').addRows([['g'], ['3']]);
  },
  'empty-row': (wb) => {
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['A', 'B']);
    sheet.addRow(['before', 1]);
    sheet.addRow([]);
    sheet.addRow(['after', 2]);
  },
  'row-width': (wb) => {
    wb.addWorksheet('S').addRows([
      ['A', 'B', 'C', 'D'],
      ['only A'],
      [null, null, 'starts at C'],
    ]);
  },
  'number-formats': (wb) => {
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['kind', 'value']);
    sheet.addRow(['percent', 0.25]).getCell(2).numFmt = '0%';
    sheet.addRow(['currency', 1234.5]).getCell(2).numFmt = '"$"#,##0.00';
    sheet.addRow(['float', 0.1 + 0.2]);
    sheet.addRow(['integer', 1234567]);
  },
  booleans: (wb) =>
    wb.addWorksheet('S').addRows([
      ['flag', 'value'],
      ['yes', true],
      ['no', false],
    ]),
  merged: (wb) => {
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['A', 'B', 'C']);
    sheet.addRow(['spans two', null, 'after']);
    sheet.mergeCells('A2:B2');
  },
};

(async () => {
  for (const [name, fill] of Object.entries(FIXTURES)) {
    const workbook = new ExcelJS.Workbook();
    workbook.created = workbook.modified = new Date('2026-01-01T00:00:00.000Z');
    fill(workbook);
    const file = path.join(__dirname, `${name}.xlsx`);
    fs.writeFileSync(file, Buffer.from(await workbook.xlsx.writeBuffer()));
  }
  console.log(`wrote ${Object.keys(FIXTURES).length} fixtures`);
})();
