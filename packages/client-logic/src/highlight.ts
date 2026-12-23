/** Words too common to mark: a search's question words, not its subject. */
const COMMON = new Set(
  'a an and are as at be but by can could did do does for from had has have how i if in into is it its may me my of on or our should so than that the their then there these they this to was we were what when where which who why will with would you your'.split(
    ' ',
  ),
);

/**
 * A passage in parts, those to mark for a search told apart: each word of the
 * passage that starts with a word of the query ("reset" marks "resets"),
 * common words aside. The parts joined are the passage.
 *
 * @example matchParts('It resets', 'reset') // [{ text: 'It ', marked: false }, { text: 'resets', marked: true }, { text: '', marked: false }]
 */
export function matchParts(
  text: string,
  query: string,
): { text: string; marked: boolean }[] {
  const words = [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length > 1 && !COMMON.has(word)),
    ),
  ];
  if (words.length === 0) return [{ text, marked: false }];
  const parts: { text: string; marked: boolean }[] = [];
  text.split(/([\p{L}\p{N}]+)/u).forEach((part, index) => {
    const marked =
      index % 2 === 1 &&
      words.some((word) => part.toLowerCase().startsWith(word));
    const last = parts.at(-1);
    if (last && !last.marked && !marked) last.text += part;
    else parts.push({ text: part, marked });
  });
  return parts;
}
