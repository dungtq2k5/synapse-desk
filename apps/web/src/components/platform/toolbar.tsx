'use client';

import { SearchIcon, XIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

/**
 * A console list's toolbar: search, selects, then a switch on the right at
 * desktop. At 390 each takes the full width, in that order.
 */
export function Toolbar({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
      {children}
    </div>
  );
}

/**
 * Search, sent 300 ms after the typing stops, with a Clear button while it
 * holds something. A value cleared from outside (Clear filters) empties the
 * box too.
 */
export function SearchBox({
  label,
  value,
  onSearch,
}: {
  label: string;
  value: string | undefined;
  onSearch: (value: string | undefined) => void;
}) {
  const [text, setText] = useState(value ?? '');
  const input = useRef<HTMLInputElement>(null);
  // What was last sent, so an outside clear can be told from a late reply.
  const sent = useRef(value ?? '');
  useEffect(() => {
    if (value === sent.current) return;
    sent.current = value ?? '';
    setText(value ?? '');
  }, [value]);
  useEffect(() => {
    const timer = globalThis.setTimeout(() => {
      const next = text.trim() || undefined;
      if (next === sent.current) return;
      sent.current = next ?? '';
      onSearch(next);
    }, 300);
    return () => globalThis.clearTimeout(timer);
  }, [text, onSearch]);

  return (
    <div className="relative w-full md:w-70">
      <SearchIcon
        aria-hidden
        className="absolute top-2.5 left-3 size-4 text-muted-foreground"
      />
      <Input
        ref={input}
        type="search"
        aria-label={label}
        placeholder={label}
        className={cn(
          'pl-9 [&::-webkit-search-cancel-button]:hidden',
          text && 'pr-8',
        )}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      {text && (
        <button
          type="button"
          aria-label="Clear search"
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            setText('');
            sent.current = '';
            onSearch(undefined);
            input.current?.focus();
          }}
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
}

/** A select whose first option means "no filter". */
export function ChoiceFilter({
  label,
  all,
  value,
  options,
  onValue,
}: {
  /** The accessible name: "Status". */
  label: string;
  /** The no-filter option's words: "All statuses". */
  all: string;
  value: string | undefined;
  options: [string, string][];
  onValue: (value: string | undefined) => void;
}) {
  return (
    <Select
      value={value ?? ''}
      onValueChange={(next) => onValue(next === 'all' ? undefined : next)}
    >
      <SelectTrigger aria-label={label} className="w-full md:w-42.5">
        <SelectValue placeholder={all} />
      </SelectTrigger>
      <SelectContent className="shadow-md">
        <SelectItem value="all">{all}</SelectItem>
        {options.map(([key, text]) => (
          <SelectItem key={key} value={key}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** "Show offboarded": a switch with its label, at the toolbar's end. */
export function SwitchFilter({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2 md:ml-auto">
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      <Label htmlFor={id}>{label}</Label>
    </div>
  );
}
