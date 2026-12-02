'use client';

import { authControllerLogoutV1 } from '@synapsedesk/api-client';
import {
  BellIcon,
  ChevronsUpDownIcon,
  LogOutIcon,
  ShieldCheckIcon,
  UserIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useTheme } from 'next-themes';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useInConsole } from '@/components/platform/console-context';
import { SidebarMenuButton } from '@/components/ui/sidebar';
import { useRealtime } from '@/components/realtime/realtime-provider';
import { useViewer } from '@/hooks/use-viewer';
import { leaveFor } from '@/lib/leave';
import { toastError } from '@/lib/toast';
import { UserAvatar } from './user-avatar';

/** Signs out and goes to sign-in; a failure is a toast with Try again. */
export function useSignOut(): () => Promise<void> {
  const realtime = useRealtime();
  const signOut = async () => {
    // Before the request: it ends this session's socket too (see `pause`).
    realtime.pause();
    try {
      await authControllerLogoutV1({});
      leaveFor('/login?signed-out');
    } catch {
      realtime.resume();
      toastError('Couldn’t sign out', 'Check your connection and try again.', {
        label: 'Try again',
        onClick: () => void signOut(),
      });
    }
  };
  return signOut;
}

/**
 * The account button at the foot of the sidebar: theme and sign-out. In the
 * platform console it says "Super Admin" and has no notification settings.
 */
export function UserMenu() {
  const { user } = useViewer();
  const inConsole = useInConsole();
  const email = inConsole ? `Super Admin · ${user?.email ?? ''}` : user?.email;
  const { theme, setTheme } = useTheme();
  const signOut = useSignOut();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* Named by what it shows, the name and the second line, then what it opens. */}
        <SidebarMenuButton size="lg">
          <UserAvatar
            name={user?.fullName ?? null}
            src={user?.avatarUrl}
            className="size-8"
          />
          <span className="grid flex-1 text-left text-sm leading-tight">
            <span className="truncate font-medium">{user?.fullName}</span>
            <span className="truncate text-xs text-muted-foreground">
              {email}
            </span>
            <span className="sr-only">, account menu</span>
          </span>
          <ChevronsUpDownIcon className="ml-auto size-4" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-60 shadow-md">
        <DropdownMenuLabel className="flex flex-col font-normal">
          <span className="font-medium">{user?.fullName}</span>
          <span className="text-xs text-muted-foreground">{user?.email}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/profile">
            <UserIcon />
            Profile
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/security">
            <ShieldCheckIcon />
            Security
          </Link>
        </DropdownMenuItem>
        {!inConsole && (
          <DropdownMenuItem asChild>
            <Link href="/notifications/settings">
              <BellIcon />
              Notification settings
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground">
          Theme
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={theme ?? 'system'}
          onValueChange={setTheme}
        >
          <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="system">System</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void signOut()}>
          <LogOutIcon />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
