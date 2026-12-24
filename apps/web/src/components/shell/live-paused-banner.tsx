'use client';

import { InfoIcon } from 'lucide-react';
import { LIVE_PAUSED } from '@synapsedesk/client-logic';
import { useRealtime } from '@/components/realtime/realtime-provider';

/**
 * Under the header while the live connection is down, and in view as the page
 * scrolls, which the header isn't. The realtime provider announces it, once per
 * drop: each page draws its own header, so a live region here would be read
 * again on every page change.
 */
export function LivePausedBanner() {
  if (!useRealtime().lost) return null;

  return (
    <section
      aria-label="Live updates"
      data-live-paused
      className="sticky top-0 z-20 flex min-h-12 gap-3 border-b border-info-border bg-info-subtle px-4 py-2 text-sm text-info-subtle-foreground md:items-center"
    >
      <InfoIcon aria-hidden className="mt-0.5 size-4 shrink-0 md:mt-0" />
      <p>
        <span className="block font-medium md:mr-1 md:inline">
          {LIVE_PAUSED.title}
        </span>{' '}
        <span>{LIVE_PAUSED.description}</span>
      </p>
    </section>
  );
}
