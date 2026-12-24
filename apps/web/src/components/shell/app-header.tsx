'use client';

import { cn } from '@/lib/utils';
import { LogOutIcon } from 'lucide-react';
import Link from 'next/link';
import { Fragment, type ReactNode } from 'react';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { Separator } from '@/components/ui/separator';
import { SidebarTrigger, useSidebar } from '@/components/ui/sidebar';
import { useViewer } from '@/hooks/use-viewer';
import { NotificationBell } from '@/components/notifications/bell';
import { useInConsole } from '@/components/platform/console-context';
import { ConsoleBar } from '@/components/platform/console-bar';
import { Button } from '@/components/ui/button';
import { LivePausedBanner } from './live-paused-banner';
import { PastDueBanner } from './organization-status';
import { useSignOut } from './user-menu';
import { VerifyEmailBanner } from './verify-email-banner';

/**
 * How a crumb shows at the phone width, in a trail of three or more: the
 * crumbs before the parent are visually hidden (a screen reader still reads
 * them, with the rest of the trail), the parent is shown whole up to 120 px,
 * and the current page takes the rest of the row. One or two crumbs show as
 * on a desktop.
 *
 * @example crumbOnPhone(0, 3) // 'hidden'
 * @example crumbOnPhone(1, 3) // 'parent'
 */
export function crumbOnPhone(
  index: number,
  length: number,
): 'hidden' | 'parent' | 'shown' {
  if (length < 3) return 'shown';
  if (index < length - 2) return 'hidden';
  return index === length - 2 ? 'parent' : 'shown';
}

/**
 * The bar above a page: the sidebar's trigger, then where the user is. The
 * last crumb is the current page; the others link back. The verify-email
 * banner sits above it, or under it on phones, where the bar comes first.
 * In the platform console the crumbs start at "Platform", the console's bar
 * takes the banner's place and Sign out the bell's. "Live updates paused" comes
 * last: it comes and goes, so it doesn't move the banners that stay.
 *
 * @example <AppHeader crumbs={[{ label: 'Tickets', href: '/tickets' }, { label: '#1042' }]} />
 */
export function AppHeader({
  crumbs,
  actions,
}: {
  crumbs: { label: string; href?: string }[];
  /** At the bar's end: a page's own buttons. */
  actions?: ReactNode;
}) {
  const { isMobile } = useSidebar();
  const inConsole = useInConsole();
  const signOut = useSignOut();
  const trail = inConsole
    ? [{ label: 'Platform', href: '/platform' }, ...crumbs]
    : crumbs;
  const banner = inConsole ? <ConsoleBar /> : <VerifyEmailBanner />;

  return (
    <>
      {!isMobile && banner}
      <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
        <SidebarTrigger
          aria-label={isMobile ? 'Open menu' : 'Toggle sidebar'}
        />
        <Separator orientation="vertical" className="mr-1 h-4!" />
        {/* One line in a fixed-height header: a long crumb truncates. */}
        <Breadcrumb className="min-w-0">
          <BreadcrumbList className="flex-nowrap">
            {trail.map((crumb, index) => (
              <Fragment key={crumb.label}>
                {index > 0 && (
                  <BreadcrumbSeparator
                    className={cn(
                      'shrink-0',
                      // On a phone, only the one between the parent and the
                      // current page.
                      crumbOnPhone(index, trail.length) !== 'shown' &&
                        'max-md:hidden',
                    )}
                  />
                )}
                {/* The page's own crumb gives way first, so the parents keep
                    their words unless there's no room even for them. */}
                <BreadcrumbItem
                  className={cn(
                    'min-w-0',
                    index === trail.length - 1 && 'shrink-[100]',
                    {
                      hidden: 'max-md:sr-only',
                      parent: 'max-md:max-w-[120px] max-md:shrink-0',
                      shown: '',
                    }[crumbOnPhone(index, trail.length)],
                  )}
                >
                  {crumb.href ? (
                    <BreadcrumbLink asChild>
                      <Link href={crumb.href} className="truncate">
                        {crumb.label}
                      </Link>
                    </BreadcrumbLink>
                  ) : (
                    <BreadcrumbPage className="truncate">
                      {crumb.label}
                    </BreadcrumbPage>
                  )}
                </BreadcrumbItem>
              </Fragment>
            ))}
          </BreadcrumbList>
        </Breadcrumb>
        <div className="ml-auto flex items-center gap-1">
          {actions}
          {inConsole ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Sign out"
              onClick={() => void signOut()}
            >
              <LogOutIcon aria-hidden />
            </Button>
          ) : (
            <NotificationBell />
          )}
        </div>
      </header>
      {!inConsole && <PastDueBanner />}
      {isMobile && banner}
      {!inConsole && <LivePausedBanner />}
    </>
  );
}

/** The crumb a ticket's pages hang from: the queue, or an end user's requests. */
export function useTicketsCrumb(): { label: string; href: string } {
  return useViewer().isAgent
    ? { label: 'Tickets', href: '/tickets' }
    : { label: 'My requests', href: '/requests' };
}
