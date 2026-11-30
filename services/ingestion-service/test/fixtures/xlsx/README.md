# `.xlsx` fixtures

Workbooks read by `src/modules/ingestion/parse-xlsx.spec.ts` (and `region.xlsx`
by `office-zip.spec.ts`). Committed rather than written at test time, so the
specs don't depend on a spreadsheet writer.

Each sheet is listed as `name: rows`; `∅` is a blank cell, `[]` an empty row.

| File | Holds |
| :--- | :--- |
| `two-sheets` | `Q1 Revenue`: Region, Actual / APAC, 1240 · `Notes`: Note / second sheet present |
| `three-sheets` | `First`: a / 1 · `Second`: b / 2 · `Third`: c / 3 |
| `region` | `S`: Region, Actual, Plan / APAC, 1240, 1100 |
| `tall-10`, `tall-700`, `tall-3000` | `Small`, `Big`, `Huge`: Region, Actual, Plan, then *n* rows `row-i, i, 2i` |
| `tall-with-gaps` | `Gaps`: as `tall` with 600 rows, every 12th row empty (551 rows with content) |
| `capped-then-more` | `Huge`: `tall` with 1,000 rows · `Afterwards`: Note / still here |
| `formula` | `Calc`: Label, Value / Total, `=SUM(B1:B1)` cached as 42 |
| `formula-no-result` | `Calc`: Label, Value / `=1+1` with no cached result |
| `rich-text` | `S`: plain, header / rich, rich text `BOLD` then `tail` (with a leading space) |
| `error` | `S`: label, value / broken, `#DIV/0!` |
| `date` | `S`: label, when / invoice, 2026-03-02T00:00Z / shipped, 2026-03-02T07:30Z |
| `blank-middle` | `S`: A, B, C / left, ∅, right |
| `pipe` | `S`: A, B / `left \| right`, kept |
| `newline` | `S`: A, B / `line one⏎line two`, kept |
| `padded` | `S`: A, B / `␣␣padded␣␣`, kept (from `padded.fods`) |
| `hyperlink` | `S`: label, link / site, `SynapseDesk` → `https://example.com` |
| `empty-sheet-only` | `Blank`: no rows |
| `empty-sheet-between` | `Alpha`: a / 1 · `Empty`: no rows · `Gamma`: g / 3 |
| `empty-row` | `S`: A, B / before, 1 / [] / after, 2 |
| `row-width` | `S`: A, B, C, D / only A / ∅, ∅, starts at C |
| `number-formats` | `S`: kind, value / percent, 0.25 as `0%` / currency, 1234.5 as `"$"#,##0.00` / float, 0.1+0.2 / integer, 1234567 |
| `booleans` | `S`: flag, value / yes, TRUE / no, FALSE |
| `merged` | `S`: A, B, C / `spans two` merged over A2:B2, after |
| `libreoffice` | Saved by LibreOffice from `libreoffice.fods` (below) |

All but `libreoffice.xlsx` were written once by `exceljs` 4.4.0, which is no
longer a dependency.

## A new or changed fixture

Write it as a flat OpenDocument spreadsheet (`.fods`, plain XML, readable in a
diff), convert it with LibreOffice, and commit both files, as
`libreoffice.xlsx` was:

```sh
soffice --headless --convert-to xlsx --outdir test/fixtures/xlsx test/fixtures/xlsx/<name>.fods
```

Then add its row to the table above.

## `libreoffice.xlsx`

A real spreadsheet program's file, which differs from a library's own: shared
strings, cell styles, a date number format, a formula filled down a column, a
merge, and a rich-text run. Its source is `libreoffice.fods`.
