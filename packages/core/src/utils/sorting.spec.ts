import { compareAlphabetically } from './sorting';

describe('compareAlphabetically', () => {
  it('sorts by letter, not by code unit', () => {
    // A bare `.sort()` puts 'Zed' first: 'Z' is below 'a' in UTF-16.
    expect(['Zed', 'apple', 'Mango'].sort(compareAlphabetically)).toEqual([
      'apple',
      'Mango',
      'Zed',
    ]);
  });
});
