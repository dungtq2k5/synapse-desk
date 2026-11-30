import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

/**
 * The reading column of Ask, Knowledge search and the article reader: 47rem
 * wide, centered in the page, with the page's own padding. A caller sets the
 * gap between its children.
 *
 * `align="start"` keeps the width but sits at the start of the page, for a
 * column that has to line up with full-width pages beside it (Knowledge
 * search under its tabs).
 *
 * @example <PageColumn className="gap-6">…</PageColumn>
 */
export function PageColumn({
  as: Tag = 'div',
  align = 'center',
  className,
  ...props
}: HTMLAttributes<HTMLElement> & {
  as?: 'div' | 'article';
  align?: 'center' | 'start';
}) {
  return (
    <Tag
      className={cn(
        'flex w-full max-w-188 flex-col px-4 py-8 md:py-12',
        align === 'center' && 'mx-auto',
        className,
      )}
      {...props}
    />
  );
}
