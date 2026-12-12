import JSZip from 'jszip';
import { assertOfficeZipFits, OfficeFileTooLarge } from './office-zip';

// The real ceilings are 256 MiB and 10,000 files: small stand-ins, so each
// boundary is a few bytes either side rather than a quarter-gigabyte inflate.
jest.mock('@synapsedesk/contracts', () => ({
  ...jest.requireActual<object>('@synapsedesk/contracts'),
  MAX_OFFICE_DECOMPRESSED_BYTES: 1000,
  MAX_OFFICE_ENTRIES: 3,
}));

const MB = 1000 / 1024 / 1024;
const zipOf = async (files: Record<string, number>, dirs: string[] = []) => {
  const zip = new JSZip();
  for (const dir of dirs) zip.folder(dir);
  for (const [name, size] of Object.entries(files))
    zip.file(name, 'x'.repeat(size));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
};
const refusal = (bytes: Buffer) =>
  assertOfficeZipFits(bytes).then(
    () => undefined,
    (error: unknown) => error,
  );

describe('the Office zip ceilings, at their edges', () => {
  it('**as many files as allowed pass; one more is refused, counting them**', async () => {
    await expect(
      assertOfficeZipFits(await zipOf({ a: 1, b: 1, c: 1 })),
    ).resolves.toBeUndefined();

    const error = await refusal(await zipOf({ a: 1, b: 1, c: 1, d: 1 }));
    expect(error).toBeInstanceOf(OfficeFileTooLarge);
    expect((error as Error).message).toBe(
      `This file expands to more than ${MB} MB when opened (4 files inside). Upload a smaller one.`,
    );
  });

  it('folders are not files', async () => {
    await expect(
      assertOfficeZipFits(await zipOf({ a: 1, b: 1, c: 1 }, ['x', 'y'])),
    ).resolves.toBeUndefined();
  });

  it('**files that reach the ceiling together pass; one byte past is refused at that file**', async () => {
    await expect(
      assertOfficeZipFits(await zipOf({ a: 500, b: 500 })),
    ).resolves.toBeUndefined();

    const error = await refusal(await zipOf({ a: 500, b: 501 }));
    expect((error as Error).message).toBe(
      `This file expands to more than ${MB} MB when opened (past the ceiling at b). Upload a smaller one.`,
    );
  });

  it('one file alone past the ceiling is refused at it', async () => {
    const error = await refusal(await zipOf({ only: 1001 }));

    expect((error as Error).message).toContain('(past the ceiling at only)');
  });

  it('**an entry that cannot be inflated ends the check: the parser refuses it**', async () => {
    const bytes = await zipOf({ a: 50, b: 2000 });
    // Two bytes inside a's compressed data, just past its name in the local
    // header: the zip still opens, and inflating a fails.
    const at = bytes.indexOf('a', 30) + 1;
    bytes.fill(0x00, at + 1, at + 3);

    await expect(assertOfficeZipFits(bytes)).resolves.toBeUndefined();
  });

  it('bytes that are not a zip pass, for the parser to judge', async () => {
    await expect(
      assertOfficeZipFits(Buffer.from('not a zip')),
    ).resolves.toBeUndefined();
  });
});
