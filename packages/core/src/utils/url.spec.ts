import { stripTrailingSlashes } from './url';

describe('stripTrailingSlashes', () => {
  it('drops every trailing slash and nothing else', () => {
    expect(stripTrailingSlashes('https://app.test//')).toBe('https://app.test');
    expect(stripTrailingSlashes('https://app.test/a/b')).toBe(
      'https://app.test/a/b',
    );
  });
});
