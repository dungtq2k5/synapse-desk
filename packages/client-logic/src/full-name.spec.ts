import { fullNameNeeds } from './full-name';

describe('fullNameNeeds', () => {
  const short = 'Enter your full name (at least 2 characters).';
  const long = 'Use 150 characters or fewer.';

  it.each([
    ['nothing', '', short],
    ['one letter in spaces', ' M ', short],
    ['two letters', 'Mo', null],
    ['150 characters in spaces', ` ${'a'.repeat(150)} `, null],
    ['151 characters', 'a'.repeat(151), long],
  ])('%s', (_, name, words) => {
    expect(fullNameNeeds(name)).toBe(words);
  });

  it('says “their” on a form about someone else', () => {
    expect(fullNameNeeds('S', 'their')).toBe(
      'Enter their full name (at least 2 characters).',
    );
  });
});
