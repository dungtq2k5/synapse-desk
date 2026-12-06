/**
 * @file A markdownlint rule: a paragraph is one line.
 *
 * Wired in through `customRules` in `.markdownlint-cli2.jsonc`, so it runs in
 * `npm run lint:md`. A paragraph (top level, in a list item or in a block
 * quote) that continues on the next line is reported at the line that breaks;
 * the fix is to join the two lines with one space. A hard break (a trailing
 * backslash or two trailing spaces) is kept, and so is everything that isn't
 * a paragraph: code, tables, headings, HTML and front matter.
 *
 * No `fixInfo`: joining prose is left to the author, who sees each line.
 */
/** Depth-first over micromark's token tree. */
const walk = (tokens, visit) => {
  for (const token of tokens) {
    visit(token);
    walk(token.children, visit);
  }
};

export default {
  names: ['no-hard-wrap'],
  description: 'A paragraph or list item is one line',
  tags: ['whitespace'],
  parser: 'micromark',
  function: (params, onError) => {
    walk(params.parsers.micromark.tokens, (token) => {
      if (token.type !== 'paragraph') return;
      token.children.forEach((child, index) => {
        if (child.type !== 'lineEnding') return;
        const before = token.children[index - 1]?.type;
        if (before === 'hardBreakEscape' || before === 'hardBreakTrailing') {
          return;
        }
        onError({ lineNumber: child.startLine });
      });
    });
  },
};
