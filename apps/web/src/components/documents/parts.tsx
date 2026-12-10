'use client';

import { useDepartmentsControllerListV1 } from '@synapsedesk/api-client';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import Link from 'next/link';
import { useMemo, type ReactNode } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useViewer } from '@/hooks/use-viewer';
import { cn, isKeyOf } from '@/lib/utils';
import { DEFAULT_SEARCH } from '@synapsedesk/contracts';

/** Department names by id, for the people who may read them. */
export function useDepartmentNames(): ReadonlyMap<string, string> {
  const { can } = useViewer();
  const departments = useDepartmentsControllerListV1(
    { limit: DEFAULT_SEARCH.MAX_LIMIT, sortBy: 'name', sortOrder: 'ASC' },
    { query: { enabled: can('department.read'), staleTime: 60_000 } },
  );
  return useMemo(
    () =>
      new Map(
        (departments.data?.data?.items ?? []).map((department) => [
          department.id,
          department.name,
        ]),
      ),
    [departments.data],
  );
}

/** "See plans and billing" for someone who can change the plan; a pointer otherwise. */
export function PlanLink({ canChange }: { canChange: boolean }) {
  return canChange ? (
    <Link
      href="/settings/billing"
      className={cn(buttonVariants({ variant: 'link' }), 'h-auto p-0')}
    >
      See plans and billing
    </Link>
  ) : (
    <span>Ask an administrator to change the plan.</span>
  );
}

/**
 * "Showing {from}–{to} of {total}", with Previous and Next. `stacked` gives
 * the buttons their own row under the count below 768 px, never one
 * wrapping row.
 */
export function Pagination({
  meta,
  onPage,
  noun,
  stacked = false,
}: {
  meta: {
    currentPage: number;
    totalPages: number;
    totalItems: number;
    itemsPerPage: number;
    itemCount: number;
  };
  onPage: (page: number) => void;
  noun: string;
  stacked?: boolean;
}) {
  const from = (meta.currentPage - 1) * meta.itemsPerPage + 1;
  const to = from + meta.itemCount - 1;
  return (
    <nav
      aria-label={`Pages of ${noun}`}
      className={cn(
        'flex gap-3 text-sm',
        stacked
          ? 'flex-col items-start md:flex-row md:items-center md:justify-between'
          : 'flex-wrap items-center justify-between',
      )}
    >
      <p className="text-muted-foreground">
        Showing {from}–{to} of {meta.totalItems.toLocaleString('en-US')}
      </p>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={meta.currentPage <= 1}
          onClick={() => onPage(meta.currentPage - 1)}
        >
          <ChevronLeftIcon aria-hidden />
          Previous
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={meta.currentPage >= Math.max(1, meta.totalPages)}
          onClick={() => onPage(meta.currentPage + 1)}
        >
          Next
          <ChevronRightIcon aria-hidden />
        </Button>
      </div>
    </nav>
  );
}

export function Empty({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border px-6 py-16 text-center">
      <div className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground [&_svg]:size-5">
        {icon}
      </div>
      <h2 className="font-medium">{title}</h2>
      <p className="max-w-sm text-sm text-muted-foreground">{description}</p>
      {action}
    </div>
  );
}

/** A filter select's "All" value, which means no filter. */
export const ALL = 'all';

/**
 * A toolbar filter: the label until something's chosen, then "{label}: {value}".
 * "All" clears it.
 */
export function FilterSelect<T extends string>({
  label,
  value,
  options,
  onValue,
}: {
  label: string;
  value: T | undefined;
  options: Readonly<Partial<Record<T, string>>>;
  /** The option picked, or undefined for All. */
  onValue: (value: T | undefined) => void;
}) {
  return (
    <Select
      value={value ?? ALL}
      onValueChange={(next) =>
        onValue(isKeyOf(options, next) ? next : undefined)
      }
    >
      <SelectTrigger aria-label={label} className="w-auto min-w-37 gap-2">
        {value ? (
          <span className="flex gap-1">
            <span className="text-muted-foreground">{label}:</span>
            <SelectValue />
          </span>
        ) : (
          <span className="text-muted-foreground">{label}</span>
        )}
      </SelectTrigger>
      <SelectContent className="shadow-md">
        <SelectItem value={ALL}>All</SelectItem>
        {Object.entries<string | undefined>(options).map(([key, text]) => (
          <SelectItem key={key} value={key}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
