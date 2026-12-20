import { CHUNK_TOKENIZER, MIN_CHUNK_TOKENS } from '@synapsedesk/contracts';
import { getEncoding } from 'js-tiktoken';
import {
  DocumentChunkerService,
  rebalanceSentenceEnds,
} from './document-chunker.service';

const chunker = new DocumentChunkerService();
const encoder = getEncoding(CHUNK_TOKENIZER);
const page = (markdown: string) => [{ pageNumber: 1, markdown }];
const texts = async (markdown: string) =>
  (await chunker.chunk(page(markdown))).map((chunk) => chunk.contentText);
/** Long enough to survive MIN_CHUNK_TOKENS, short enough to stay one chunk. */
const body = (label: string) => `${label} `.repeat(MIN_CHUNK_TOKENS * 4).trim();

describe('the chunker splits at the coarsest boundary the text has', () => {
  // Each text has exactly one kind of boundary and is several chunks long, so a
  // chunk can only end cleanly if that boundary is the one it split at.
  const units = (count: number, unit: (i: number) => string, join: string) =>
    Array.from({ length: count }, (_, i) => unit(i)).join(join);

  it.each([
    [
      'paragraphs',
      units(40, (i) => `${'word '.repeat(40)}end${i}.`, '\n\n'),
      /end\d+\.$/,
    ],
    [
      'lines',
      units(40, (i) => `${'word '.repeat(40)}end${i}.`, '\n'),
      /end\d+\.$/,
    ],
    ['。 sentences', units(300, (i) => `这是第${i}句话`, '。') + '。', /。$/],
    ['！ sentences', units(300, (i) => `这是第${i}句话`, '！') + '！', /！$/],
    ['？ sentences', units(300, (i) => `这是第${i}句话`, '？') + '？', /？$/],
    [
      '". " sentences',
      units(200, (i) => `Item ${i} is listed here`, '. ') + '.',
      /\.$/,
    ],
    [
      '"! " sentences',
      units(200, (i) => `Item ${i} is listed here`, '! ') + '!',
      /!$/,
    ],
    [
      '"? " sentences',
      units(200, (i) => `Item ${i} is listed here`, '? ') + '?',
      /\?$/,
    ],
  ])('**%s end every chunk on that boundary**', async (_kind, text, ending) => {
    const chunks = await texts(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk).toMatch(ending);
  });

  it('**words are never cut**', async () => {
    const vocabulary = new Set(
      Array.from({ length: 50 }, (_, i) => `token${i}`),
    );
    const text = Array.from({ length: 2000 }, (_, i) => `token${i % 50}`).join(
      ' ',
    );

    const chunks = await texts(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      for (const word of chunk.split(' '))
        expect(vocabulary.has(word)).toBe(true);
    }
  });

  it('**a text with no boundary at all is still split by size**', async () => {
    const chunks = await texts('x'.repeat(20_000));

    expect(chunks.length).toBeGreaterThan(1);
  });
});

describe('the heading pass', () => {
  it('**a heading must start its line**, and may be followed by any run of spaces', async () => {
    const [first, second] = await texts(
      `##   Spaced\n${body('alpha')}\nIntro # not a heading ${body('beta')}`,
    );

    expect(first.startsWith('Spaced\n\nalpha')).toBe(true);
    expect(first).toContain('Intro # not a heading');
    expect(second).toBeUndefined();
  });

  it('a heading’s trailing spaces are not part of its name', async () => {
    const [chunk] = await texts(`# Title   \n${body('alpha')}`);

    expect(chunk.startsWith('Title\n\nalpha')).toBe(true);
  });

  it('**text before the first heading carries no heading**, and each section only its own text', async () => {
    const [intro, first, second] = await texts(
      `${body('intro')}\n# One\n${body('one')}\n# Two\n${body('two')}`,
    );

    expect(intro.startsWith('intro')).toBe(true);
    expect(first.startsWith('One\n\none')).toBe(true);
    expect(first).not.toContain('intro');
    expect(second.startsWith('Two\n\ntwo')).toBe(true);
    expect(second).not.toContain('one');
  });

  it('**a section keeps its lines and its code fences**', async () => {
    const [chunk] = await texts(
      `# Code\n${body('alpha')}\n~~~\n# a comment\n~~~\n  \`\`\`\n${body('beta')}\n  \`\`\``,
    );

    expect(chunk).toBe(
      `Code\n\n${body('alpha')}\n~~~\n# a comment\n~~~\n  \`\`\`\n${body('beta')}\n  \`\`\``,
    );
  });

  it('a document of headings alone is one section', async () => {
    const headings = Array.from(
      { length: 12 },
      (_, i) => `# Heading number ${i}`,
    ).join('\n');

    await expect(texts(headings)).resolves.toEqual([headings]);
  });

  it(`**a chunk of exactly ${MIN_CHUNK_TOKENS} tokens is kept; one fewer is dropped**`, async () => {
    const words = (count: number) =>
      Array.from({ length: count }, () => 'word').join(' ');
    expect(encoder.encode(words(MIN_CHUNK_TOKENS)).length).toBe(
      MIN_CHUNK_TOKENS,
    );

    await expect(texts(words(MIN_CHUNK_TOKENS))).resolves.toHaveLength(1);
    await expect(texts(words(MIN_CHUNK_TOKENS - 1))).resolves.toHaveLength(0);
  });
});

describe('moving a sentence’s terminator back', () => {
  it('**takes only the terminator and the spaces after it**', () => {
    expect(rebalanceSentenceEnds(['Hi', '.Next'])).toEqual(['Hi.', 'Next']);
    expect(rebalanceSentenceEnds(['Hi', '.  Next'])).toEqual(['Hi.', 'Next']);
    expect(rebalanceSentenceEnds(['Hi', '.\nNext'])).toEqual(['Hi.', 'Next']);
  });

  it('**a terminator inside a piece stays where it is**', () => {
    expect(rebalanceSentenceEnds(['Hi', 'one. two'])).toEqual([
      'Hi',
      'one. two',
    ]);
  });

  it('**attaches to the previous text without its trailing spaces**', () => {
    expect(rebalanceSentenceEnds(['  Hi  ', '. Next'])).toEqual([
      '  Hi.',
      'Next',
    ]);
  });

  it('**leaves a terminator alone after a piece that is only spaces**, then drops that piece', () => {
    expect(rebalanceSentenceEnds(['   ', '. Next'])).toEqual(['. Next']);
  });

  it('drops pieces that are only spaces', () => {
    expect(rebalanceSentenceEnds(['a', '   ', '\n'])).toEqual(['a']);
  });
});

describe('a document that quotes a special token', () => {
  it('**is chunked, counting `<|endoftext|>` as the characters it is**', async () => {
    const markdown = `${body('word')} <|endoftext|> <|fim_prefix|>`;
    const [chunk] = await chunker.chunk(page(markdown));

    expect(chunk.contentText).toContain('<|endoftext|>');
    expect(chunk.tokenCount).toBe(encoder.encode(markdown, [], []).length);
  });
});
