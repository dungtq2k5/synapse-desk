import { matchParts } from './highlight';

const marked = (text: string, query: string) =>
  matchParts(text, query)
    .filter((part) => part.marked)
    .map((part) => part.text);

describe('matchParts', () => {
  it.each([
    [
      'the start of a word',
      'It resets on Reset day',
      'reset',
      ['resets', 'Reset'],
    ],
    ['not the middle of one', 'A preset', 'reset', []],
    ['common words aside', 'When does it reset?', 'when does the', []],
    ['one letter aside', 'A b c', 'b', []],
    ['accents', 'Café Élan', 'café', ['Café']],
    ['numbers', 'Error 1042', '#1042', ['1042']],
    ['an empty query', 'Anything', '', []],
  ])('marks %s', (_, text, query, words) => {
    expect(marked(text, query)).toEqual(words);
  });

  it('the parts joined are the passage, spacing kept', () => {
    const text = '  The allowance\n\nresets — on 1 January.  ';
    expect(
      matchParts(text, 'allowance reset')
        .map((part) => part.text)
        .join(''),
    ).toBe(text);
  });
});
