import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { useOrganizationCache } from './use-organization-cache';

describe('useOrganizationCache', () => {
  it('refreshes the organization’s own queries, and nothing else', () => {
    const queryClient = new QueryClient();
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => useOrganizationCache(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    });

    void result.current();

    const [[filters]] = invalidate.mock.calls;
    const matches = (queryKey: unknown[]) =>
      filters!.predicate!({ queryKey } as never);
    expect(matches(['/api/v1/organizations/current'])).toBe(true);
    expect(matches(['/api/v1/organizations/current/settings'])).toBe(true);
    expect(matches(['/api/v1/organizations'])).toBe(false);
    expect(matches(['/api/v1/tickets'])).toBe(false);
    expect(matches([42])).toBe(false);
  });
});
