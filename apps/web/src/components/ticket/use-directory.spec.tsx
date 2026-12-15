import { ApiError } from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { ok, stubApi, type Call } from '@/test/api';
import {
  serverMessage,
  useDepartments,
  usePeople,
  usePeopleIn,
  useTicketCache,
} from './use-directory';

const me = (permissionCodes: string[]) =>
  ok({ user: { id: 'u1' }, permissionCodes, departmentIds: [] });
const page = (items: unknown[]) =>
  ok({ items, total: items.length, page: 1, limit: 100, totalPages: 1 });

function render<T>(hook: () => T, queryClient = new QueryClient()) {
  queryClient.setDefaultOptions({ queries: { retry: false } });
  return renderHook(hook, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}
const asked = (calls: Call[], path: string) =>
  calls.filter((call) => call.url.split('?')[0] === path);

describe('the directory', () => {
  it('lists departments by name for who may read them, all of them in one page', async () => {
    const calls = stubApi({
      'GET /api/v1/users/me': me(['department.read']),
      'GET /api/v1/departments': page([
        { id: 'd1', name: 'Billing' },
        { id: 'd2', name: 'Facilities' },
      ]),
    });

    const { result } = render(() => useDepartments());

    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(result.current.names.get('d2')).toBe('Facilities');
    const [list] = asked(calls, '/api/v1/departments');
    expect(new URL(list.url, 'http://x').searchParams.toString()).toBe(
      'page=1&limit=100&sortBy=name&sortOrder=ASC',
    );
  });

  it('asks for nothing it may not read', async () => {
    const calls = stubApi({ 'GET /api/v1/users/me': me([]) });

    const departments = render(() => useDepartments());
    const people = render(() => usePeople());
    await waitFor(() =>
      expect(asked(calls, '/api/v1/users/me').length).toBeGreaterThan(0),
    );

    expect(asked(calls, '/api/v1/departments')).toEqual([]);
    expect(asked(calls, '/api/v1/users')).toEqual([]);
    expect(departments.result.current.items).toEqual([]);
    expect(people.result.current.names.size).toBe(0);
  });

  it('names people by full name, sorted by it, and lists a department’s only when one is chosen', async () => {
    const calls = stubApi({
      'GET /api/v1/users/me': me(['user.read']),
      'GET /api/v1/users': page([{ user: { id: 'u2', fullName: 'Jordan' } }]),
    });

    const people = render(() => usePeople());
    const nobody = render(() => usePeopleIn(null));
    const facilities = render(() => usePeopleIn('d2'));

    await waitFor(() =>
      expect(people.result.current.names.get('u2')).toBe('Jordan'),
    );
    await waitFor(() =>
      expect(facilities.result.current.items).toHaveLength(1),
    );
    expect(nobody.result.current.items).toEqual([]);
    const queries = asked(calls, '/api/v1/users').map(
      (call) => new URL(call.url, 'http://x').searchParams,
    );
    expect(queries.every((query) => query.get('sortBy') === 'fullName')).toBe(
      true,
    );
    expect(queries.map((query) => query.get('departmentId'))).toEqual(
      expect.arrayContaining([null, 'd2']),
    );
    expect(
      queries.filter((query) => query.get('departmentId') === null),
    ).toHaveLength(1);
  });

  it('puts a ticket answer in the cache, or refreshes it, and always its history and the lists', () => {
    const queryClient = new QueryClient();
    const set = jest.spyOn(queryClient, 'setQueryData');
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    const { result } = render(() => useTicketCache('t1'), queryClient);
    const keys = () =>
      invalidate.mock.calls.map(([filters]) => filters?.queryKey?.[0]);

    result.current({
      success: true,
      message: 'OK',
      data: { id: 't1' },
    } as never);
    expect(set).toHaveBeenCalledWith(['/api/v1/tickets/t1'], expect.anything());
    expect(keys()).toEqual([
      '/api/v1/tickets/t1/history',
      '/api/v1/tickets/t1/assignments',
      '/api/v1/tickets',
    ]);

    invalidate.mockClear();
    result.current();
    expect(keys()).toEqual([
      '/api/v1/tickets/t1',
      '/api/v1/tickets/t1/history',
      '/api/v1/tickets/t1/assignments',
      '/api/v1/tickets',
    ]);
  });

  it('says the server’s words for its refusal, and to check the connection otherwise', () => {
    expect(
      serverMessage(new ApiError(409, { error: 'Already assigned!' })),
    ).toBe('Already assigned!');
    expect(serverMessage(new TypeError('Failed to fetch'))).toBe(
      'Check your connection and try again.',
    );
  });
});
