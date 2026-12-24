import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * A `google.protobuf.Timestamp` becomes a `Date` only through
 * `packages/grpc-proto/src/mappers/timestamp.ts`.
 *
 * A conversion written by hand, `new Date(ts.seconds * 1000)`, drops the nanos
 * and usually papers over a missing field with `?? 0`, which reads as 1970.
 * `requireProtoTimestamp` keeps the milliseconds and throws naming the field;
 * `fromProtoTimestamp` keeps them and answers undefined, which `?? new Date(0)`
 * would turn into 1970 again.
 *
 * Scanned from the code toward the mapper: any `.seconds` multiplied by 1000
 * in a service's or package's source is a hand-rolled copy, and so is a
 * `{ seconds, nanos }` written out, which `toProtoTimestamp` builds.
 */
describe('proto timestamps convert through the grpc-proto mapper', () => {
  /** `.seconds` and then `* 1000` on the same line, or a missing one as 1970. */
  const HAND_ROLLED =
    /\.seconds\b[^;\n]*\*\s*1_?000\b|new Date\([^;\n]*\bseconds\b[^;\n]*\*\s*1_?000\b|\?\?\s*new Date\(0\)|\bseconds\b\s*[:,][^;{}]*\bnanos\b(?!\??:\s*number)/g;

  const MAPPER = 'packages/grpc-proto/src/mappers/timestamp.ts';

  const sourceFiles = (): string[] =>
    repoFiles('services/**/*.ts', 'packages/**/*.ts').filter(
      (file) =>
        file.includes('/src/') &&
        !file.includes('/generated/') &&
        !file.endsWith('.spec.ts') &&
        file !== MAPPER,
    );

  it('**1. no source file converts a Timestamp by hand**', () => {
    const violations = readListed(sourceFiles()).flatMap(({ path, text }) =>
      [...text.matchAll(HAND_ROLLED)].map(
        ([match]) =>
          `${path}: \`${match}\` — use requireProtoTimestamp or fromProtoTimestamp`,
      ),
    );

    expect(violations).toEqual([]);
  });

  it('**2. …and the scan can see one**', () => {
    const source = [
      'expiresAt: new Date((response.expiresAt?.seconds ?? 0) * 1000),',
      'new Date(Number(cycleStart.seconds) * 1000)',
      'new Date(ts.seconds * 1_000)',
      'createdAt: fromProtoTimestamp(row.createdAt) ?? new Date(0),',
      'new Date(seconds * 1_000)',
      'expiresAt: { seconds: Math.floor(ms / 1000), nanos: 0 },',
      'return { seconds, nanos };',
      'setResendAt(Date.now() + seconds * 1000);',
    ].join('\n');

    expect([...source.matchAll(HAND_ROLLED)]).toHaveLength(7);
  });

  it('**3. the scan reaches real files, and the mapper is the one exemption**', () => {
    const files = sourceFiles();

    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain(
      'services/ingestion-service/src/modules/auth-client/auth-reference.service.ts',
    );
    expect(files).not.toContain(MAPPER);
  });
});
