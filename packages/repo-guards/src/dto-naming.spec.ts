import { readListed, repoFiles } from '@synapsedesk/testing/repo-files';

/**
 * Every class in `<entity>-response.dto.ts` ends `ResponseDto`.
 *
 * `development-conventions.md` §12.1 states it, and the reason is the import
 * line: a `ValidationPipe` runs on request DTOs and never on response ones, so
 * "does this class get validated?" has to be answerable without opening the
 * file. A class named `…Dto` sitting among responses answers it wrongly.
 *
 * **Written because the rule was unenforced and three violations had shipped.**
 * `PlanSubscriberProjectionDto`, `FailedInvitationDto` and
 * `InvitationPreviewRowDto` all sat in `*-response.dto.ts` files, and all three
 * were found the way `mapper-naming.spec.ts` records for its own rule — a
 * person happening to look, once, for an unrelated reason. Two of them were
 * still unnoticed when the third was renamed by hand.
 *
 * **Scanned from the CODE toward the rule**, the same direction and for the
 * same reason as its sibling: the reverse can only confirm that names already
 * written down are still spelled correctly, which is not where violations come
 * from.
 */
describe('response DTO classes carry the ResponseDto suffix', () => {
  /**
   * `export class Foo` — the declaration, not a reference to one.
   *
   * Anchored to the start of a LINE (`m`), which is what keeps a commented-out
   * `// export class OldDto {}` from being reported. Test 2 below caught that:
   * the unanchored form flagged a class that does not exist.
   */
  const DECLARATION = /^export class ([A-Za-z0-9_]+)/gm;

  /**
   * Response DTO files only.
   *
   * `git ls-files` rather than a directory walk, so an untracked scratch file
   * cannot fail the suite and a file deleted but not staged cannot pass it.
   */
  const responseFiles = (): string[] =>
    repoFiles('services/**/*-response.dto.ts', 'packages/**/*-response.dto.ts');

  /**
   * Every REST DTO file that is NOT a response file.
   *
   * `.gql-dto.ts` is excluded because GraphQL answers to a different rule —
   * §12.1 gives the DECORATOR the naming authority there, so a class name
   * carries no obligation.
   */
  const requestFiles = (): string[] =>
    repoFiles('services/**/*.dto.ts', 'packages/**/*.dto.ts').filter(
      (file) =>
        !file.endsWith('-response.dto.ts') && !file.endsWith('.gql-dto.ts'),
    );

  const offenders = (source: string): string[] =>
    [...source.matchAll(DECLARATION)]
      .map(([, name]) => name)
      .filter((name) => !name.endsWith('ResponseDto'));

  it('**1. every class in a response file is named for what it is**', () => {
    const violations: string[] = [];

    for (const { path: file, text: source } of readListed(responseFiles())) {
      for (const name of offenders(source)) {
        violations.push(`${file}: ${name} — expected a ResponseDto suffix`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('**2. …and the scan can actually SEE a violation**', () => {
    // The half that stops test 1 passing because the regex matched nothing. A
    // guard that scans zero classes is indistinguishable from a clean repo, and
    // this repo has shipped that shape before.
    const source = [
      'export class GoodResponseDto {}',
      'export class BadDto {}',
      '// export class CommentedDto {}',
    ].join('\n');

    expect(offenders(source)).toEqual(['BadDto']);
  });

  it('**3. no response class hides in a REQUEST file**', () => {
    // The other half of §12.1, and the half that has teeth: a `ValidationPipe`
    // runs on request DTOs and never on response ones, so a response class
    // filed among requests makes "does this get validated?" unanswerable from
    // the import line. `inbound-attachment.dto.ts` held three of them, and its
    // own docblock said so — "which is why it carries no validators" — without
    // anything acting on it.
    const violations: string[] = [];

    for (const { path: file, text: source } of readListed(requestFiles())) {
      for (const [, name] of source.matchAll(DECLARATION)) {
        if (!name.endsWith('ResponseDto')) continue;

        violations.push(
          `${file}: ${name} — a response class belongs in <entity>-response.dto.ts`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it('**4. the scan reaches real files, not an empty list**', () => {
    // `git ls-files` with a glob that matches nothing exits cleanly, so test 1
    // would pass over zero files and report a compliance it never checked.
    const files = responseFiles();

    expect(files.length).toBeGreaterThan(10);
    expect(files.every((file) => file.endsWith('-response.dto.ts'))).toBe(true);
    expect(requestFiles().length).toBeGreaterThan(10);
  });

  /** `export const FOO` at the start of a line: a value exported from the file. */
  const EXPORTED_CONST = /^export const ([A-Za-z0-9_]+)/gm;

  it('**5. a DTO file exports no `const`**', () => {
    // `development-conventions.md` §10: constants and literal unions go in a
    // topic-named config file, and a cross-service one in
    // `packages/contracts`. A constant declared beside a DTO is found only by
    // whoever opens that DTO, and the next service needing it copies it.
    const violations: string[] = [];

    for (const { path: file, text: source } of readListed([
      ...responseFiles(),
      ...requestFiles(),
    ])) {
      for (const [, name] of source.matchAll(EXPORTED_CONST)) {
        violations.push(
          `${file}: ${name} — a constant belongs in a config file`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it('**6. …and that scan can see one**', () => {
    const source = [
      'export const LIMITS = [1, 2] as const;',
      '// export const OLD = 1;',
      'export class LimitResponseDto {}',
    ].join('\n');

    expect(
      [...source.matchAll(EXPORTED_CONST)].map(([, name]) => name),
    ).toEqual(['LIMITS']);
  });

  /** `export type Foo` or `export interface Foo` at the start of a line. */
  const EXPORTED_TYPE = /^export (?:type|interface) ([A-Za-z0-9_]+)/gm;

  it('**7. every exported type in a response file is named for what it is**', () => {
    // A response shape declared as a type (a union of response classes, as
    // `LoginOutcomeResponseDto` is) answers the same question a class does:
    // what a route returns. And a type in a response file that isn't one
    // belongs beside its producer, not among the responses.
    const violations: string[] = [];

    for (const { path: file, text: source } of readListed(responseFiles())) {
      for (const [, name] of source.matchAll(EXPORTED_TYPE)) {
        if (name.endsWith('ResponseDto')) continue;
        violations.push(`${file}: ${name} — expected a ResponseDto suffix`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('**8. …and that scan can see one**', () => {
    const source = [
      'export type OutcomeResponseDto = A | B;',
      'export type Outcome = A | B;',
      'export interface Shape { a: string }',
      '// export type Old = A;',
    ].join('\n');

    expect([...source.matchAll(EXPORTED_TYPE)].map(([, name]) => name)).toEqual(
      ['OutcomeResponseDto', 'Outcome', 'Shape'],
    );
  });

  /** An `import … from 'class-validator'` (or `class-transformer`), multi-line included. */
  const VALIDATION_IMPORT =
    /^import[^;]*?from ['"](class-validator|class-transformer)['"]/gm;

  /** REST and GraphQL response files: nothing validates or transforms a response. */
  const allResponseFiles = (): string[] =>
    repoFiles(
      'services/**/*-response.dto.ts',
      'services/**/*-response.gql-dto.ts',
      'packages/**/*-response.dto.ts',
      'packages/**/*-response.gql-dto.ts',
    );

  it('**9. no response file imports `class-validator` or `class-transformer`**', () => {
    // A response is never validated or transformed, so those decorators would
    // be dead code read as a promise. What the published document needs (a
    // `format`, an enum) is stated with `@ApiProperty`.
    const violations: string[] = [];

    for (const { path: file, text: source } of readListed(allResponseFiles())) {
      for (const [, from] of source.matchAll(VALIDATION_IMPORT)) {
        violations.push(
          `${file}: imports ${from} — nothing validates or transforms a response`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it('**10. …and that scan can see one, over real files**', () => {
    const source = [
      "import { ApiProperty } from '@nestjs/swagger';",
      'import {',
      '  IsUUID,',
      "} from 'class-validator';",
      "// import { Type } from 'class-transformer';",
      "import { Type } from 'class-transformer';",
    ].join('\n');

    expect(
      [...source.matchAll(VALIDATION_IMPORT)].map(([, from]) => from),
    ).toEqual(['class-validator', 'class-transformer']);
    expect(
      allResponseFiles().filter((file) => file.endsWith('.gql-dto.ts')).length,
    ).toBeGreaterThan(5);
  });
});
