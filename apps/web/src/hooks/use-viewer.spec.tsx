import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { ok, stubApi } from '@/test/api';
import { useViewer } from './use-viewer';

const render = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderHook(() => useViewer(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
};

describe('useViewer', () => {
  it('reads the person, what they may do, and whether they are an agent', async () => {
    stubApi({
      'GET /api/v1/users/me': ok({
        user: { id: 'u1', fullName: 'Maya' },
        permissionCodes: ['ticket.read.all', 'ticket.update'],
        hasPassword: false,
        isSuperAdmin: true,
        organizationName: 'Acme',
        departmentIds: ['d1'],
      }),
    });

    const { result } = render();

    await waitFor(() => expect(result.current.user).not.toBeNull());
    expect(result.current).toMatchObject({
      user: { id: 'u1', fullName: 'Maya' },
      hasPassword: false,
      isSuperAdmin: true,
      organizationName: 'Acme',
      departmentIds: ['d1'],
      isAgent: true,
    });
    expect(result.current.can('ticket.update')).toBe(true);
    expect(result.current.can('role.read')).toBe(false);
  });

  it('assumes the least until the answer comes', () => {
    globalThis.fetch = jest.fn(() => new Promise<Response>(() => undefined));

    const { result } = render();

    expect(result.current).toMatchObject({
      user: null,
      hasPassword: true,
      isSuperAdmin: false,
      organizationName: null,
      departmentIds: [],
      isAgent: false,
    });
    expect(result.current.can('ticket.read.all')).toBe(false);
  });
});
