const LINKABLE = /^(https?:|mailto:)/i;

/**
 * Whether a URL written in Markdown may become a link: `http`, `https` and
 * `mailto` only. Anything else, a relative path included, stays as its text.
 *
 * A security rule: the text comes from people and from the AI, and a
 * `javascript:` or `data:` link would run what they wrote.
 *
 * @example isLinkable('https://example.com') // true
 * @example isLinkable('javascript:alert(1)') // false
 */
export function isLinkable(url: string | null | undefined): url is string {
  return typeof url === 'string' && LINKABLE.test(url);
}
