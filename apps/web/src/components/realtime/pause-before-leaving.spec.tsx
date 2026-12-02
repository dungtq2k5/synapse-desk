import type { OrganizationResponseDto } from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DangerZone } from '@/components/settings/organization-danger';
import { useSignOut } from '@/components/shell/user-menu';
import { leaveFor } from '@/lib/leave';
import { fail, ok, stubApi, type Reply } from '@/test/api';
import '@/test/dom';

/**
 * An action that ends the viewer's own session or workspace stops realtime
 * BEFORE its request. Its answer closes this tab's socket from the server;
 * a live socket would answer that close by reading `/users/me`, and the 401's
 * sign-in redirect would beat the action's own navigation (CI, deleting the
 * organization). A failed action brings realtime back.
 */
jest.mock('@/lib/leave', () => ({ leaveFor: jest.fn() }));
jest.mock('@/lib/toast', () => ({ toastError: jest.fn() }));
const realtime = { pause: jest.fn(), resume: jest.fn() };
jest.mock('@/components/realtime/realtime-provider', () => ({
  useRealtime: () => realtime,
}));
jest.mock('@/hooks/use-viewer', () => ({ useViewer: () => ({}) }));

beforeEach(() => {
  realtime.pause.mockClear();
  realtime.resume.mockClear();
  jest.mocked(leaveFor).mockClear();
});

function wrap(node: React.ReactNode, routes: Record<string, Reply>) {
  const calls = stubApi(routes);
  render(
    <QueryClientProvider client={new QueryClient()}>
      {node}
    </QueryClientProvider>,
  );
  return { calls, user: userEvent.setup() };
}

/** `pause` ran before the request that `method path` sent. */
function pausedBefore(
  calls: { method: string; url: string }[],
  method: string,
  path: string,
) {
  const request = calls.findIndex(
    (call) => call.method === method && call.url.endsWith(path),
  );
  expect(request).toBeGreaterThanOrEqual(0);
  expect(realtime.pause.mock.invocationCallOrder[0]).toBeLessThan(
    (globalThis.fetch as jest.Mock).mock.invocationCallOrder[request],
  );
}

const ORGANIZATION = { name: 'Northwind' } as OrganizationResponseDto;

async function deleteOrganization(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Delete organization' }));
  const dialog = screen.getByRole('alertdialog');
  await user.type(
    within(dialog).getByLabelText('Why are you deleting it?'),
    'Closing down',
  );
  await user.type(
    within(dialog).getByLabelText('Type Northwind to confirm'),
    'Northwind',
  );
  await user.click(
    within(dialog).getByRole('button', { name: 'Delete organization' }),
  );
}

function SignOut() {
  const signOut = useSignOut();
  return (
    <button type="button" onClick={() => void signOut()}>
      Sign out
    </button>
  );
}

describe('an action that ends the session stops realtime first', () => {
  it('deleting the organization', async () => {
    const { calls, user } = wrap(<DangerZone organization={ORGANIZATION} />, {
      'DELETE /api/v1/organizations/current': ok({}),
    });
    await deleteOrganization(user);

    await waitFor(() =>
      expect(leaveFor).toHaveBeenCalledWith(
        '/login?organization-deleted=Northwind',
      ),
    );
    pausedBefore(calls, 'DELETE', '/organizations/current');
    expect(realtime.resume).not.toHaveBeenCalled();
  });

  it('deleting the organization that fails brings realtime back', async () => {
    const { user } = wrap(<DangerZone organization={ORGANIZATION} />, {
      'DELETE /api/v1/organizations/current': fail(503, 'Unavailable'),
    });
    await deleteOrganization(user);

    await waitFor(() => expect(realtime.resume).toHaveBeenCalledTimes(1));
    expect(leaveFor).not.toHaveBeenCalled();
  });

  it('signing out', async () => {
    const { calls, user } = wrap(<SignOut />, {
      'POST /api/v1/auth/logout': ok({}),
    });
    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() =>
      expect(leaveFor).toHaveBeenCalledWith('/login?signed-out'),
    );
    pausedBefore(calls, 'POST', '/auth/logout');
  });

  it('signing out that fails brings realtime back', async () => {
    const { user } = wrap(<SignOut />, {
      'POST /api/v1/auth/logout': fail(503, 'Unavailable'),
    });
    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => expect(realtime.resume).toHaveBeenCalledTimes(1));
    expect(leaveFor).not.toHaveBeenCalled();
  });
});
