'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

/** Sent to a link as the guard holds it back, for what shows it to make way. */
export const LINK_HELD = 'leave-guard:held';
/**
 * Sent to a held link that has left the page by the time its page is gone to:
 * its own click can't run any more, so what that did is for its listener.
 */
export const LINK_FOLLOWED = 'leave-guard:followed';

/**
 * Asks before leaving a page with something to lose: a link to another page of
 * ours waits for a confirmation (`pending` is where it was going, kept until
 * `stay` or `leave` even if nothing is left to lose by then), and closing or
 * reloading the tab gets the browser's own prompt. The App Router has no
 * navigation hook to cancel, so links are caught as they're clicked: what
 * navigates some other way, Back included, isn't.
 *
 * @example
 * const guard = useLeaveGuard(dirty);
 * <AlertDialog open={guard.pending !== null} onOpenChange={(open) => !open && guard.stay()}>
 */
export function useLeaveGuard(dirty: boolean) {
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);
  const held = useRef<HTMLAnchorElement | null>(null);
  // While the held link is clicked again, by `leave`.
  const passing = useRef(false);

  useEffect(() => {
    if (!dirty) return;

    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const click = (event: MouseEvent) => {
      if (
        passing.current ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const link = (event.target as Element | null)?.closest('a[href]');
      if (!(link instanceof HTMLAnchorElement) || link.target === '_blank') {
        return;
      }
      const to = new URL(link.href);
      if (to.origin !== location.origin) return;
      // Only its `#` differs, if anything: the page stays.
      if (to.pathname + to.search === location.pathname + location.search) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      held.current = link;
      setPending(to.pathname + to.search + to.hash);
      link.dispatchEvent(new Event(LINK_HELD));
    };

    globalThis.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', click, true);
    return () => {
      globalThis.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', click, true);
    };
  }, [dirty]);

  return {
    pending,
    stay: () => setPending(null),
    /** Whether the link has left the page since, so focus can't go back to it. */
    linkGone: () => held.current?.isConnected === false,
    /**
     * Goes where the link was going, what there was to lose left behind. The
     * link is clicked again, so all it normally does happens: the phone's menu
     * closes, a notification is marked read.
     */
    leave: () => {
      const link = held.current;
      setPending(null);
      if (!pending || !link) return;
      if (link.isConnected) {
        passing.current = true;
        link.click();
        passing.current = false;
      } else {
        link.dispatchEvent(new Event(LINK_FOLLOWED));
        router.push(pending);
      }
    },
  };
}
