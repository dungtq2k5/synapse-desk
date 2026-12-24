import { readRepoFiles } from '@synapsedesk/testing/repo-files';
import { stripComments } from '@synapsedesk/testing/strip-comments';

/**
 * The web never tests an error's sentence to decide what to show: it reads
 * `ApiError.refusal`, `refusedFields` or the status, so rewording a sentence
 * can't change a screen.
 *
 * It finds a pattern, a search or a comparison on the same expression as
 * `.message`, `serverMessage(…)`, `asSentence(…)`, `refusalText(…)` or a
 * failed row's `reason`, and on a name assigned from one of them in the same
 * file. It can't follow a sentence into another function's parameter, nor see
 * a lookup in a table keyed by sentences.
 */
describe('a refusal’s sentence', () => {
  const SENTENCE =
    '(?:\\w+(?:\\)|\\?)?\\.message|(?:serverMessage|asSentence|refusalText)\\([^()]*(?:\\([^()]*\\))?[^()]*\\)|\\brow\\.reason)';
  const TESTED = (sentence: string) =>
    new RegExp(
      [
        // /pattern/.test(message), PATTERN.exec(message)
        `\\.(?:test|exec)\\(\\s*${sentence}`,
        // message.includes('…'), message.replace(…).match(…)
        `${sentence}(?:\\.(?:replace|trim|toLowerCase)\\([^()]*\\))*\\??\\.(?:match|matchAll|search|includes|startsWith|endsWith|indexOf)\\(`,
        // message === '…', '…' === message
        `${sentence}\\s*[!=]==\\s*(?!null|undefined)`,
        `['"\`]\\s*[!=]==\\s*${sentence}`,
      ].join('|'),
    );

  const tests = (text: string): boolean => {
    const code = stripComments(text);
    const names = [
      ...code.matchAll(
        new RegExp(`\\bconst (\\w+)(?:: [^=\\n]+)? =[^;{}]*?${SENTENCE}`, 'g'),
      ),
    ].map(([, name]) => `\\b${name}\\b`);

    return [SENTENCE, ...names].some((sentence) => TESTED(sentence).test(code));
  };

  it.each([
    'if (/storage/i.test(error.message)) full();',
    'const id = /price (\\S+)/.exec(failed.message)?.[1];',
    "if (error.message.includes('storage')) full();",
    'if (/Cannot move/.test(serverMessage(failed))) no();',
    'const message = asSentence(error.message);\nif (/storage/.test(message)) full();',
    'const sentence =\n  error instanceof ApiError ? asSentence(error.message) : null;\nif (sentence === DOMAIN_TAKEN) no();',
    "if ((error as Error).message === 'Taken!') no();",
  ])('is seen tested in %j', (text) => {
    expect(tests(text)).toBe(true);
  });

  it.each([
    "toastError('Couldn’t save', serverMessage(error));",
    'if (error.status === 409) return asSentence(error.message);',
    'const message = asSentence(error.message);\nreturn { message };',
  ])('may be shown: %j', (text) => {
    expect(tests(text)).toBe(false);
  });

  it('**no file of the web tests one**', () => {
    const files = readRepoFiles('apps/web/src').filter(
      ({ path }) => /\.tsx?$/.test(path) && !/\.spec\.tsx?$/.test(path),
    );
    expect(files.length).toBeGreaterThan(100);

    expect(
      files.filter(({ text }) => tests(text)).map(({ path }) => path),
    ).toEqual([]);
  });
});
