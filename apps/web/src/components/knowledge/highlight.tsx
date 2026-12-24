import type { ReactNode } from 'react';
import { matchParts } from '@synapsedesk/client-logic';

/**
 * A passage with the query's words marked. The marks are Semi Bold and
 * underlined, so they don't rely on color.
 *
 * @example highlight('The allowance resets on 1 January', 'When does the allowance reset?')
 */
export function highlight(text: string, query: string): ReactNode[] {
  return matchParts(text, query).map((part, index) =>
    part.marked ? (
      <mark
        key={index}
        className="bg-transparent font-semibold text-current underline underline-offset-2"
      >
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  );
}
