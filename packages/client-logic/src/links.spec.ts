import { isLinkable } from './links';

describe('isLinkable', () => {
  it.each([
    'https://example.com',
    'http://example.com/a?b=c',
    'HTTPS://EXAMPLE.COM',
    'mailto:help@example.com',
  ])('**%s may be a link**', (url) => {
    expect(isLinkable(url)).toBe(true);
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.com/1',
    'intent://scan/#Intent;end',
    'tel:+15550100',
    '//example.com',
    '/tickets/1',
    'httpsx://example.com',
    // Only the start counts, so a scheme later in the URL opens nothing.
    'javascript:alert(1)//https://example.com',
    '',
    null,
    undefined,
  ])('**%j stays text**', (url) => {
    expect(isLinkable(url)).toBe(false);
  });
});
