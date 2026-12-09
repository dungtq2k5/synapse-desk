import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react-native';
import { usersControllerGetCurrentUserV1 } from '@synapsedesk/api-client';
import {
  CONNECTION_REFUSED_CODES,
  REALTIME_EVENTS,
} from '@synapsedesk/contracts';
import { RealtimeProvider } from './realtime';

/** The socket's handlers by event, as the provider registers them. */
const mockHandlers = new Map<string, (frame?: unknown) => void>();
jest.mock('socket.io-client', () => ({
  io: () => ({
    on: (event: string, handler: (frame?: unknown) => void) =>
      mockHandlers.set(event, handler),
    connect: jest.fn(),
    disconnect: jest.fn(),
    removeAllListeners: jest.fn(),
    active: true,
  }),
}));
const mockCheck = jest.fn();
jest.mock('./auth', () => ({ useAuth: () => ({ check: mockCheck }) }));
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  usersControllerGetCurrentUserV1: jest.fn(),
}));

const COUNT = ['/api/v1/notifications/unread-count'];
const TICKETS = ['/api/v1/tickets'];

/** The provider in a fresh cache, with invalidation recorded. */
async function renderProvider() {
  // No garbage-collection timer: a count set here would hold Jest open.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  const invalidate = jest
    .spyOn(queryClient, 'invalidateQueries')
    .mockResolvedValue();
  await render(
    <QueryClientProvider client={queryClient}>
      <RealtimeProvider>{null}</RealtimeProvider>
    </QueryClientProvider>,
  );
  // A key, or "feed" for the predicate that matches the notification feed.
  const keys = () =>
    invalidate.mock.calls.map(
      ([filters]) =>
        filters?.queryKey ??
        (filters?.predicate?.({
          queryKey: ['/api/v1/notifications', 'feed', {}],
        } as never)
          ? 'feed'
          : filters),
    );
  const count = () =>
    queryClient.getQueryData<{ data: { count: number; countedAt: string } }>(
      COUNT,
    )?.data;
  return { invalidate, keys, count };
}

beforeEach(() => {
  mockHandlers.clear();
  jest.clearAllMocks();
});

/** The server refuses the socket with `code`, then closes it. */
async function refused(code: unknown) {
  await act(() =>
    mockHandlers.get(REALTIME_EVENTS.connectionRefused)?.({
      success: false,
      message: 'refused',
      data: { code },
    }),
  );
  await act(() => mockHandlers.get('disconnect')?.('io server disconnect'));
}

describe('RealtimeProvider', () => {
  it.each([
    REALTIME_EVENTS.notificationNew,
    REALTIME_EVENTS.notificationUpdated,
  ])(
    'refreshes the requests, the unread count and the feed on %s',
    async (event) => {
      const { keys } = await renderProvider();

      await act(() => mockHandlers.get(event)?.());
      expect(keys()).toEqual([TICKETS, COUNT, 'feed']);
    },
  );

  it('takes the count notification:read carries, and refreshes the feed', async () => {
    const { keys, count } = await renderProvider();

    await act(() =>
      mockHandlers.get(REALTIME_EVENTS.notificationRead)?.({
        recipientId: 'u1',
        notificationIds: ['n1'],
        change: 'read',
        unreadCount: 4,
        countedAt: '2026-12-08T10:00:00.000000Z',
      }),
    );
    expect(count()).toEqual({
      count: 4,
      countedAt: '2026-12-08T10:00:00.000000Z',
    });
    expect(keys()).toEqual(['feed']);
  });

  it('takes the count notification:unread-count carries, and nothing else', async () => {
    const { keys, count } = await renderProvider();

    await act(() =>
      mockHandlers.get(REALTIME_EVENTS.notificationUnreadCount)?.({
        count: 2,
        countedAt: '2026-12-08T10:00:00.000000Z',
      }),
    );
    expect(count()).toEqual({
      count: 2,
      countedAt: '2026-12-08T10:00:00.000000Z',
    });
    expect(keys()).toEqual([]);
  });

  it('checks the session again when the organization is unavailable', async () => {
    await renderProvider();
    await refused(CONNECTION_REFUSED_CODES.organizationUnavailable);
    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(usersControllerGetCurrentUserV1).not.toHaveBeenCalled();
  });

  it('refreshes the cookies when unauthenticated', async () => {
    jest.mocked(usersControllerGetCurrentUserV1).mockResolvedValue({} as never);
    await renderProvider();
    await refused(CONNECTION_REFUSED_CODES.unauthenticated);
    expect(usersControllerGetCurrentUserV1).toHaveBeenCalledTimes(1);
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('reads a code this build doesn’t know as none: it only reconnects later', async () => {
    await renderProvider();
    await refused('FROM_A_NEWER_SERVER');
    expect(mockCheck).not.toHaveBeenCalled();
    expect(usersControllerGetCurrentUserV1).not.toHaveBeenCalled();
  });
});
