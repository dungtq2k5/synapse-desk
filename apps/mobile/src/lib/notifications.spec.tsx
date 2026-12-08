import {
  notificationsControllerArchiveV1,
  notificationsControllerMarkManyReadV1,
  notificationsControllerMarkReadV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { AccessibilityInfo } from 'react-native';
import {
  newer,
  notificationRoute,
  setCount,
  useMarkTicketNotificationsRead,
  useNotificationActions,
  useUnreadCount,
} from './notifications';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  notificationsControllerMarkReadV1: jest.fn(),
  notificationsControllerArchiveV1: jest.fn(),
  notificationsControllerMarkManyReadV1: jest.fn(),
}));

const COUNT = ['/api/v1/notifications/unread-count'];
const FEED = ['/api/v1/notifications', 'feed', {}];

const answer = (unreadCount: number, countedAt: string, updated = 1) => ({
  data: { unreadCount, countedAt, updated },
});

/** A hook in a fresh cache, with invalidations recorded. */
async function inCache<T>(
  hook: () => T,
  seed?: (queryClient: QueryClient) => void,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  seed?.(queryClient);
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const rendered = await renderHook(hook, { wrapper });
  const count = () =>
    queryClient.getQueryData<{ data: { count: number } }>(COUNT)?.data.count;
  // Whether some invalidation's predicate matched the feed.
  const feedRefetched = () =>
    invalidate.mock.calls.some(([filters]) =>
      filters?.predicate?.({ queryKey: FEED } as never),
    );
  return { ...rendered, queryClient, invalidate, count, feedRefetched };
}

/** Runs `write`, then lets the cache tell its observers (on the next timer tick). */
const counted = (write: () => void) =>
  act(async () => {
    write();
    await new Promise((done) => setTimeout(done, 0));
  });

beforeEach(() => jest.clearAllMocks());

describe('newer', () => {
  it.each([
    [
      'a later count',
      '2026-12-08T10:00:00.000001Z',
      '2026-12-08T10:00:00.000002Z',
      true,
    ],
    [
      'an earlier count',
      '2026-12-08T10:00:00.000002Z',
      '2026-12-08T10:00:00.000001Z',
      false,
    ],
    [
      'the same moment',
      '2026-12-08T10:00:00.000001Z',
      '2026-12-08T10:00:00.000001Z',
      false,
    ],
    ['nothing held', undefined, '2026-12-08T10:00:00.000001Z', true],
    ['a count with no time', '2026-12-08T10:00:00.000001Z', '', true],
  ])('takes %s: %p then %p → %p', (_name, held, incoming, wins) => {
    expect(newer(held, incoming)).toBe(wins);
  });
});

describe('notificationRoute', () => {
  it('opens a ticket’s request by id', () => {
    expect(
      notificationRoute({ resourceType: 'TICKET', resourceId: 't1' }),
    ).toBe('/tickets/t1');
  });

  it.each([
    [{ resourceType: 'ORGANIZATION', resourceId: 'o1' }],
    [{ resourceType: 'TICKET', resourceId: null }],
    [{ resourceType: null, resourceId: null }],
  ] as const)('opens nothing for %j', (notification) => {
    expect(notificationRoute(notification)).toBeNull();
  });
});

describe('useUnreadCount', () => {
  it('keeps the newer count, whichever arrives last', async () => {
    // Already counted, so the query (fresh forever) never fetches.
    const { result, queryClient } = await inCache(useUnreadCount, (client) =>
      setCount(client, 1, '2026-12-08T10:00:00.000001Z'),
    );
    expect(result.current).toBe(1);

    await counted(() =>
      setCount(queryClient, 5, '2026-12-08T10:00:00.000003Z'),
    );
    expect(result.current).toBe(5);
    // An older count arrives late: the newer one stays.
    await counted(() =>
      setCount(queryClient, 9, '2026-12-08T10:00:00.000002Z'),
    );
    expect(result.current).toBe(5);
    await counted(() =>
      setCount(queryClient, 3, '2026-12-08T10:00:00.000004Z'),
    );
    expect(result.current).toBe(3);
  });
});

describe('useNotificationActions', () => {
  it('marks one read: the badge takes the answer’s count and the feed refetches', async () => {
    jest
      .mocked(notificationsControllerMarkReadV1)
      .mockResolvedValue(answer(2, '2026-12-08T10:00:00Z') as never);
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const { result, count, feedRefetched } = await inCache(
      useNotificationActions,
    );

    await act(() => result.current.markRead('n1'));
    expect(notificationsControllerMarkReadV1).toHaveBeenCalledWith('n1', {});
    expect(count()).toBe(2);
    expect(feedRefetched()).toBe(true);
    expect(announce).toHaveBeenCalledWith('Marked as read');
    expect(result.current.failed).toBe(false);
  });

  it('says nothing when opening marks it read', async () => {
    jest
      .mocked(notificationsControllerMarkReadV1)
      .mockResolvedValue(answer(2, '2026-12-08T10:00:00Z') as never);
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const { result } = await inCache(useNotificationActions);

    await act(() => result.current.markRead('n1', true));
    expect(announce).not.toHaveBeenCalled();
  });

  it('says a write failed, refetches the feed, and clears it on the next write', async () => {
    jest
      .mocked(notificationsControllerArchiveV1)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(answer(1, '2026-12-08T10:00:00Z') as never);
    const { result, feedRefetched } = await inCache(useNotificationActions);

    await act(() => result.current.archive('n1'));
    expect(result.current.failed).toBe(true);
    expect(feedRefetched()).toBe(true);

    await act(() => result.current.archive('n1'));
    expect(result.current.failed).toBe(false);
  });

  it('marks several read in one request, and none with no request', async () => {
    jest
      .mocked(notificationsControllerMarkManyReadV1)
      .mockResolvedValue(answer(0, '2026-12-08T10:00:00Z', 2) as never);
    const { result, count } = await inCache(useNotificationActions);

    await act(() => result.current.markManyRead([]));
    expect(notificationsControllerMarkManyReadV1).not.toHaveBeenCalled();

    await act(() => result.current.markManyRead(['n1', 'n2']));
    expect(notificationsControllerMarkManyReadV1).toHaveBeenCalledWith({
      ids: ['n1', 'n2'],
    });
    expect(count()).toBe(0);
  });

  it('archives several one request each, the badge taking the last answer', async () => {
    jest
      .mocked(notificationsControllerArchiveV1)
      .mockResolvedValueOnce(answer(4, '2026-12-08T10:00:00.000001Z') as never)
      .mockResolvedValueOnce(answer(3, '2026-12-08T10:00:00.000002Z') as never);
    const { result, count } = await inCache(useNotificationActions);

    await act(() => result.current.archiveMany(['n1', 'n2']));
    expect(
      jest
        .mocked(notificationsControllerArchiveV1)
        .mock.calls.map(([id]) => id),
    ).toEqual(['n1', 'n2']);
    expect(count()).toBe(3);
  });
});

describe('useMarkTicketNotificationsRead', () => {
  it('reads a ticket’s notifications; the badge takes the count when any changed', async () => {
    const markMany = jest.mocked(notificationsControllerMarkManyReadV1);
    markMany.mockResolvedValueOnce(
      answer(7, '2026-12-08T10:00:00Z', 0) as never,
    );
    const { result, count, feedRefetched } = await inCache(
      useMarkTicketNotificationsRead,
    );

    await counted(() => result.current('t1'));
    expect(markMany).toHaveBeenCalledWith({
      resourceType: 'TICKET',
      resourceId: 't1',
    });
    // Nothing changed: the count and the feed stay as they are.
    expect(count()).toBeUndefined();
    expect(feedRefetched()).toBe(false);

    markMany.mockResolvedValueOnce(
      answer(1, '2026-12-08T10:00:01Z', 2) as never,
    );
    await counted(() => result.current('t1'));
    expect(count()).toBe(1);
    expect(feedRefetched()).toBe(true);
  });
});
