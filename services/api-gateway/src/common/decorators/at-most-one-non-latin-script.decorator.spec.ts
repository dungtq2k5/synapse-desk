import { validateSync } from 'class-validator';
import { AtMostOneNonLatinScript } from './at-most-one-non-latin-script.decorator';

class Languages {
  @AtMostOneNonLatinScript()
  languages: unknown;
}

const errors = (languages: unknown) =>
  validateSync(Object.assign(new Languages(), { languages })).flatMap((error) =>
    Object.values(error.constraints ?? {}),
  );

describe('AtMostOneNonLatinScript', () => {
  it('**two non-Latin scripts are refused, saying which scripts and why**', () => {
    const [error] = validateSync(
      Object.assign(new Languages(), { languages: ['ja', 'zh'] }),
    );
    expect(Object.keys(error.constraints ?? {})).toEqual([
      'atMostOneNonLatinScript',
    ]);
    expect(errors(['ja', 'zh'])).toEqual([
      'languages may name at most one of ja, zh — two non-Latin scripts make OCR markedly worse than either alone',
    ]);
  });

  it('**one non-Latin script with any Latin ones is accepted**, and none at all', () => {
    expect(errors(['en', 'ja', 'fr'])).toEqual([]);
    expect(errors(['zh'])).toEqual([]);
    expect(errors(['en', 'de'])).toEqual([]);
    expect(errors([])).toEqual([]);
  });

  it('a value that is not a list is left to the other validators', () => {
    expect(errors('ja,zh')).toEqual([]);
    expect(errors(undefined)).toEqual([]);
  });
});
