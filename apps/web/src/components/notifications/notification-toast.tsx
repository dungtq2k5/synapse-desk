'use client';

import {
  NotificationPriority,
  type NotificationRealtimePayload,
} from '@synapsedesk/contracts';
import { XIcon } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { notificationHref } from '@synapsedesk/client-logic';
import { LINK_FOLLOWED, LINK_HELD } from '@/hooks/use-leave-guard';
import { cn } from '@/lib/utils';
import { NotificationAvatar, PriorityLabel } from './notification-item';

/**
 * A new notification, as a toast: the avatar with its type, title, body, the
 * priority's words, Open and dismiss. `HIGH` and `CRITICAL` carry a rule and
 * stay until dismissed (the caller sets the duration).
 */
export function NotificationToast({
  payload,
  onOpen,
  onDismiss,
}: {
  payload: NotificationRealtimePayload;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const href = notificationHref(payload.actionUrl);
  const link = useRef<HTMLAnchorElement>(null);
  const latest = useRef({ onOpen, onDismiss });
  useEffect(() => {
    latest.current = { onOpen, onDismiss };
  });
  // Held back by a leave guard: the toast makes way for its dialog, which it
  // would cover on a phone, and counts as opened only if the person leaves.
  useEffect(() => {
    // Not removed with the toast: the guard tells the link after it has gone.
    link.current?.addEventListener(LINK_HELD, () => latest.current.onDismiss());
    link.current?.addEventListener(LINK_FOLLOWED, () =>
      latest.current.onOpen(),
    );
  }, []);
  const high = payload.priority === NotificationPriority.HIGH;
  const critical = payload.priority === NotificationPriority.CRITICAL;
  return (
    <div
      className={cn(
        'flex w-[min(24rem,calc(100vw-2rem))] items-start gap-3 rounded-lg border bg-popover p-4 text-sm text-popover-foreground shadow-lg',
        (high || critical) && 'border-l-[3px]',
        high && 'border-l-warning-border',
        critical && 'border-l-destructive-border',
      )}
    >
      {/* The live payload names no actor: a person for a ticket's news, the
          system's mark for the rest. */}
      <NotificationAvatar
        type={payload.type}
        actorName={null}
        system={!payload.type.startsWith('ticket.')}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="font-medium">{payload.title}</p>
        {payload.body && (
          <p className="line-clamp-2 text-xs text-muted-foreground">
            {payload.body}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <PriorityLabel priority={payload.priority} />
          {href && (
            // A link, so a page with something to lose can ask first.
            <Button asChild variant="outline" size="xs">
              <Link ref={link} href={href} onClick={onOpen}>
                Open
              </Link>
            </Button>
          )}
        </div>
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Dismiss"
        onClick={onDismiss}
      >
        <XIcon aria-hidden />
      </Button>
    </div>
  );
}
