import { titleFrom } from './tickets';

describe('titleFrom', () => {
  it('takes the first sentence', () => {
    expect(
      titleFrom('When does the allowance reset? I started in March.'),
    ).toBe('When does the allowance reset?');
  });

  it('falls back to the whole question when the first sentence is too short', () => {
    expect(titleFrom('A? Where is the policy?')).toBe(
      'A? Where is the policy?',
    );
  });

  it('is null under three characters', () => {
    expect(titleFrom('  Hi ')).toBeNull();
  });

  it('cuts at the last word boundary within 255 characters', () => {
    const title = titleFrom(`${'word '.repeat(60)}end`);
    expect(title?.length).toBeLessThanOrEqual(255);
    expect(title?.endsWith('word')).toBe(true);
  });
});
