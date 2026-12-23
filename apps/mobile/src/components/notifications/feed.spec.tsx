import {
  ApiError,
  notificationsControllerArchiveV1,
  notificationsControllerListV1,
  notificationsControllerMarkManyReadV1,
  notificationsControllerMarkReadV1,
  type NotificationResponseDto,
} from '@synapsedesk/api-client';
import {
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import { router } from 'expo-router';
import { AccessibilityInfo } from 'react-native';
import { setCount } from '@/lib/notifications';
import { byDay, MAX_SELECTION, NotificationFeed } from './feed';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  notificationsControllerListV1: jest.fn(),
  notificationsControllerMarkReadV1: jest.fn(),
  notificationsControllerArchiveV1: jest.fn(),
  notificationsControllerMarkManyReadV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn() },
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const NOW = new Date();
const HOUR = 60 * 60 * 1000;

let serial = 0;
/** A notification, unread and about a ticket unless `over` says otherwise. */
function note(
  over: Partial<NotificationResponseDto> = {},
): NotificationResponseDto {
  serial += 1;
  return {
    id: `n${serial}`,
    organizationId: 'o1',
    type: 'ticket.message_created',
    priority: 'NORMAL',
    title: `New reply on ticket #${1000 + serial}`,
    body: 'There is a new message on this ticket.',
    data: {},
    actionUrl: `/tickets/${1000 + serial}`,
    actorId: 'u2',
    resourceType: 'TICKET',
    resourceId: `t${serial}`,
    groupKey: null,
    groupCount: 1,
    readAt: null,
    archivedAt: null,
    createdAt: new Date(NOW.getTime() - HOUR).toISOString(),
    ...over,
  };
}

const page = (
  items: NotificationResponseDto[],
  more: { nextCursor: string } | null = null,
) => ({
  data: {
    items,
    hasMore: Boolean(more),
    nextCursor: more?.nextCursor ?? null,
  },
});

const list = jest.mocked(notificationsControllerListV1);
const announced = () =>
  jest
    .mocked(AccessibilityInfo.announceForAccessibility)
    .mock.calls.map(([text]) => text);
const written = (unreadCount: number) => ({
  data: { unreadCount, countedAt: new Date().toISOString(), updated: 1 },
});

/**
 * Delivers React Query's pending notifications inside `act`. A query's answer
 * reaches the component on React Query's own timer, after the `act` that
 * resolved it; a callback queued now runs in that same flush, after them.
 */
const settled = () =>
  act(() => new Promise<void>((done) => notifyManager.schedule(done)));

/** The feed in a fresh cache, its count already known. */
async function renderFeed(count = 3) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  setCount(queryClient, count, '2026-12-08T10:00:00.000001Z');
  await render(
    <QueryClientProvider client={queryClient}>
      <NotificationFeed />
    </QueryClientProvider>,
  );
  return queryClient;
}

beforeEach(() => {
  jest.clearAllMocks();
  // A failed row can leave queued answers behind; they'd reach the next row.
  list.mockReset();
  serial = 0;
  jest
    .spyOn(AccessibilityInfo, 'announceForAccessibility')
    .mockImplementation(() => undefined);
});

describe('byDay', () => {
  it('groups by day heading, in the order they came', () => {
    const now = new Date('2026-12-08T12:00:00');
    const at = (iso: string) =>
      note({ createdAt: new Date(iso).toISOString() });
    const [a, b, c, d] = [
      at('2026-12-08T11:00:00'),
      at('2026-12-08T09:00:00'),
      at('2026-12-07T09:00:00'),
      at('2026-12-01T09:00:00'),
    ];

    expect(
      byDay([a, b, c, d], now).map(([day, group]) => [
        day,
        group.map(({ id }) => id),
      ]),
    ).toEqual([
      ['Today', [a.id, b.id]],
      ['Yesterday', [c.id]],
      ['Dec 1', [d.id]],
    ]);
  });
});

describe('NotificationFeed', () => {
  it('shows the count and the notifications under their days', async () => {
    // Now, not an hour ago: in the first hour after midnight that's yesterday.
    const reply = note({ createdAt: NOW.toISOString() });
    const old = note({
      readAt: NOW.toISOString(),
      createdAt: new Date(NOW.getTime() - 30 * 24 * HOUR).toISOString(),
    });
    list.mockResolvedValue(page([reply, old]) as never);
    await renderFeed();

    expect(await screen.findByText(reply.title)).toBeOnTheScreen();
    expect(screen.getByText('3 unread')).toBeOnTheScreen();
    expect(screen.getByLabelText('Today')).toBeOnTheScreen();
    expect(list).toHaveBeenCalledWith(
      { limit: 20, cursor: undefined },
      expect.anything(),
    );
    // Only the unread one has the dot; "That’s everything." with no more.
    expect(screen.getAllByTestId('unread-dot')).toHaveLength(1);
    expect(screen.getByText('That’s everything.')).toBeOnTheScreen();
  });

  it('opens Notification settings', async () => {
    list.mockResolvedValue(page([]) as never);
    await renderFeed();
    // Settled first: the button is there before the list is.
    await screen.findByText('No notifications yet');

    await fireEvent.press(screen.getByRole('link', { name: 'Settings' }));
    expect(router.push).toHaveBeenCalledWith('/notification-settings');
  });

  it('marks everything read up to the count, even when the loaded page is read', async () => {
    const read = note({ readAt: NOW.toISOString() });
    list.mockResolvedValue(page([read], { nextCursor: 'c2' }) as never);
    jest
      .mocked(notificationsControllerMarkManyReadV1)
      .mockResolvedValue(written(0) as never);
    await renderFeed();

    await fireEvent.press(await screen.findByText('Mark all as read'));
    expect(notificationsControllerMarkManyReadV1).toHaveBeenCalledWith({
      all: true,
      before: '2026-12-08T10:00:00.000001Z',
    });
    await settled();
    expect(screen.queryByText('Mark all as read')).toBeNull();
  });

  it('reads the count again on a pull, so new rows bring the button', async () => {
    const [read, arrived] = [note({ readAt: NOW.toISOString() }), note()];
    list.mockResolvedValue(page([read]) as never);
    // The count's hook calls its fetch inside the module, past any mock of it.
    const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: { count: 1, countedAt: '2026-12-08T10:00:00.000002Z' },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    await renderFeed(0);
    await screen.findByText(read.title);
    expect(screen.queryByText('Mark all as read')).toBeNull();

    list.mockResolvedValue(page([arrived, read]) as never);
    const { refreshControl } = screen.root!.props as {
      refreshControl: { props: { onRefresh: () => void } };
    };
    await act(() => refreshControl.props.onRefresh());

    expect(await screen.findByText('Mark all as read')).toBeTruthy();
    expect(screen.getByText('1 unread')).toBeTruthy();
    fetched.mockRestore();
  });

  it('offers no "Mark all as read" with a count of 0', async () => {
    const unread = note();
    list.mockResolvedValue(page([unread]) as never);
    await renderFeed(0);

    await screen.findByText(unread.title);
    expect(screen.queryByText('Mark all as read')).toBeNull();
  });

  it('opens a ticket’s notification: marked read quietly, then its request', async () => {
    const reply = note();
    list.mockResolvedValue(page([reply]) as never);
    jest
      .mocked(notificationsControllerMarkReadV1)
      .mockResolvedValue(written(2) as never);
    await renderFeed();

    const row = await screen.findByTestId(`notification-${reply.id}`);
    expect(row).toHaveProp('role', 'link');
    expect(row.props.accessibilityLabel).toMatch(
      new RegExp(`^${reply.title}, Unread, `),
    );
    await fireEvent.press(row);
    expect(notificationsControllerMarkReadV1).toHaveBeenCalledWith(
      reply.id,
      {},
    );
    expect(router.push).toHaveBeenCalledWith(`/tickets/${reply.resourceId}`);
  });

  it('opens nothing for a notification with no screen here, and a read one stays as is', async () => {
    const plan = note({
      type: 'billing.plan_changed',
      actorId: null,
      resourceType: 'ORGANIZATION',
      resourceId: 'o1',
      readAt: NOW.toISOString(),
    });
    list.mockResolvedValue(page([plan]) as never);
    await renderFeed();

    const row = await screen.findByTestId(`notification-${plan.id}`);
    expect(row).toHaveProp('role', 'button');
    expect(
      screen.getByTestId('system-mark', { includeHiddenElements: true }),
    ).toBeOnTheScreen();
    await fireEvent.press(row);
    expect(notificationsControllerMarkReadV1).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('marks one read or archives it from its actions', async () => {
    const reply = note();
    list.mockResolvedValue(page([reply]) as never);
    jest
      .mocked(notificationsControllerMarkReadV1)
      .mockResolvedValue(written(2) as never);
    jest
      .mocked(notificationsControllerArchiveV1)
      .mockResolvedValue(written(2) as never);
    await renderFeed();

    await fireEvent.press(
      await screen.findByLabelText(`Actions for ${reply.title}`),
    );
    const sheet = screen.getByLabelText(reply.title);
    await fireEvent.press(within(sheet).getByText('Mark as read'));
    expect(notificationsControllerMarkReadV1).toHaveBeenCalledWith(
      reply.id,
      {},
    );
    expect(router.push).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByLabelText(`Actions for ${reply.title}`));
    await fireEvent.press(
      within(screen.getByLabelText(reply.title)).getByText('Archive'),
    );
    expect(notificationsControllerArchiveV1).toHaveBeenCalledWith(reply.id, {});
  });

  it('offers only Archive for a read one', async () => {
    const read = note({ readAt: NOW.toISOString() });
    list.mockResolvedValue(page([read]) as never);
    await renderFeed();

    await fireEvent.press(
      await screen.findByLabelText(`Actions for ${read.title}`),
    );
    const sheet = screen.getByLabelText(read.title);
    expect(within(sheet).getByText('Archive')).toBeOnTheScreen();
    expect(within(sheet).queryByText('Mark as read')).toBeNull();
  });

  it('offers only what applies: no actions for a read, archived one', async () => {
    const done = note({
      readAt: NOW.toISOString(),
      archivedAt: NOW.toISOString(),
    });
    list.mockResolvedValue(page([done]) as never);
    await renderFeed();

    await screen.findByText('Archived');
    expect(screen.queryByLabelText(`Actions for ${done.title}`)).toBeNull();
  });

  it('says a write failed, in one line', async () => {
    const reply = note();
    list.mockResolvedValue(page([reply]) as never);
    jest
      .mocked(notificationsControllerArchiveV1)
      .mockRejectedValue(new Error('offline'));
    await renderFeed();

    await fireEvent.press(
      await screen.findByLabelText(`Actions for ${reply.title}`),
    );
    await fireEvent.press(screen.getByText('Archive'));
    expect(
      await screen.findByText(
        'Couldn’t update those notifications. Try again in a moment.',
      ),
    ).toHaveProp('role', 'alert');
  });

  it('filters by unread, type and archived, as the web’s query', async () => {
    list.mockResolvedValue(page([note()]) as never);
    await renderFeed();
    await screen.findByText('Unread only');

    await fireEvent.press(screen.getByText('Unread only'));
    expect(list).toHaveBeenLastCalledWith(
      { limit: 20, unreadOnly: true, cursor: undefined },
      expect.anything(),
    );

    await fireEvent.press(screen.getByTestId('type-filter'));
    const sheet = screen.getByLabelText('Type');
    // An end user's types: the Tickets group only.
    expect(
      within(sheet)
        .getAllByRole('radio')
        .map((option) => within(option).getByText(/./).props.children),
    ).toEqual([
      'All types',
      'Assigned to you',
      'Reassigned',
      'Escalated',
      'Status changed',
      'New messages',
    ]);
    expect(within(sheet).queryByText('Usage and billing')).toBeNull();
    await fireEvent.press(within(sheet).getByText('New messages'));
    expect(list).toHaveBeenLastCalledWith(
      {
        limit: 20,
        unreadOnly: true,
        type: 'ticket.message_created',
        cursor: undefined,
      },
      expect.anything(),
    );
    expect(screen.getByTestId('type-filter')).toHaveProp(
      'accessibilityLabel',
      'Type: New messages',
    );

    await fireEvent.press(screen.getByText('Show archived'));
    expect(list).toHaveBeenLastCalledWith(
      {
        limit: 20,
        unreadOnly: true,
        type: 'ticket.message_created',
        includeArchived: true,
        cursor: undefined,
      },
      expect.anything(),
    );
  });

  it('says when nothing matches the filters, and clears them', async () => {
    list.mockResolvedValue(page([]) as never);
    await renderFeed();
    expect(await screen.findByText('No notifications yet')).toBeOnTheScreen();

    await fireEvent.press(screen.getByText('Unread only'));
    expect(await screen.findByText('No notifications match')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Clear filters'));
    expect(await screen.findByText('No notifications yet')).toBeOnTheScreen();
    // The unfiltered list shows from the cache; its read again has already
    // been answered, and its result reaches the feed after this act.
    await settled();
    expect(list).toHaveBeenLastCalledWith(
      { limit: 20, cursor: undefined },
      expect.anything(),
    );
  });

  it('says it couldn’t load, and tries again', async () => {
    list.mockRejectedValueOnce(new Error('down'));
    await renderFeed();
    expect(
      await screen.findByText('Couldn’t load notifications'),
    ).toBeOnTheScreen();

    list.mockResolvedValue(page([note()]) as never);
    await fireEvent.press(screen.getByText('Try again'));
    expect(
      await screen.findByText('New reply on ticket #1001'),
    ).toBeOnTheScreen();
  });

  it('loads the next page by its cursor', async () => {
    const [first, second] = [note(), note()];
    list.mockResolvedValueOnce(page([first], { nextCursor: 'c2' }) as never);
    list.mockResolvedValueOnce(page([second]) as never);
    await renderFeed();

    await fireEvent.press(await screen.findByText('Load more'));
    expect(await screen.findByText(second.title)).toBeOnTheScreen();
    expect(list).toHaveBeenLastCalledWith(
      { limit: 20, cursor: 'c2' },
      expect.anything(),
    );
    expect(screen.getByText(first.title)).toBeOnTheScreen();
    expect(screen.getByText('That’s everything.')).toBeOnTheScreen();
    expect(announced()).toEqual(['1 more loaded']);
  });

  it('reloads from the top when the feed refuses the cursor, replacing the list', async () => {
    const [first, second, fresh] = [note(), note(), note()];
    list.mockResolvedValueOnce(page([first], { nextCursor: 'c2' }) as never);
    list.mockResolvedValueOnce(page([second], { nextCursor: 'c3' }) as never);
    list.mockRejectedValueOnce(
      new ApiError(400, {
        error: 'The cursor is not one this feed issued!',
      }),
    );
    let reread!: (value: unknown) => void;
    list.mockReturnValueOnce(new Promise((done) => (reread = done)) as never);
    await renderFeed();
    await fireEvent.press(await screen.findByText('Load more'));
    await screen.findByText(second.title);
    jest.mocked(AccessibilityInfo.announceForAccessibility).mockClear();

    await fireEvent.press(screen.getByText('Load more'));
    await settled();
    // Page one alone, read from the top; the list stays meanwhile.
    expect(list).toHaveBeenCalledTimes(4);
    expect(list.mock.lastCall?.[0]).toEqual({ limit: 20 });
    expect(screen.getByText(first.title)).toBeOnTheScreen();
    expect(screen.queryByLabelText('Loading notifications')).toBeNull();

    await act(() => {
      reread(page([fresh, first, second], { nextCursor: 'c4' }));
    });
    await settled();
    expect(await screen.findByText(fresh.title)).toBeOnTheScreen();
    for (const item of [first, second]) {
      expect(screen.getAllByText(item.title)).toHaveLength(1);
    }
    expect(list).toHaveBeenCalledTimes(4);
    expect(announced()).toEqual([
      'The list was out of date, so it was reloaded from the top',
    ]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Load more')).toBeOnTheScreen();
  });

  it('says the reload failed, in one line, when page one can’t be read again', async () => {
    const [first, second] = [note(), note()];
    list.mockResolvedValueOnce(page([first], { nextCursor: 'c2' }) as never);
    list.mockResolvedValueOnce(page([second], { nextCursor: 'c3' }) as never);
    list.mockRejectedValueOnce(new ApiError(400, null));
    list.mockRejectedValueOnce(new ApiError(503, null));
    await renderFeed();
    await fireEvent.press(await screen.findByText('Load more'));
    await screen.findByText(second.title);
    jest.mocked(AccessibilityInfo.announceForAccessibility).mockClear();

    await fireEvent.press(screen.getByText('Load more'));
    expect(
      await screen.findByText(
        'Couldn’t load more notifications. Try again in a moment.',
      ),
    ).toHaveProp('role', 'alert');
    expect(list).toHaveBeenCalledTimes(4);
    expect(announced()).toEqual(['Couldn’t load more notifications']);
    expect(screen.getByText(first.title)).toBeOnTheScreen();
    expect(screen.getByText('Try again')).toBeOnTheScreen();
  });

  it('says Load more failed, in one line, and tries again', async () => {
    const [first, second] = [note(), note()];
    list.mockResolvedValueOnce(page([first], { nextCursor: 'c2' }) as never);
    list.mockRejectedValueOnce(new ApiError(503, null));
    await renderFeed();

    await fireEvent.press(await screen.findByText('Load more'));
    expect(
      await screen.findByText(
        'Couldn’t load more notifications. Try again in a moment.',
      ),
    ).toHaveProp('role', 'alert');
    expect(announced()).toEqual(['Couldn’t load more notifications']);
    expect(screen.getByText(first.title)).toBeOnTheScreen();
    expect(list).toHaveBeenCalledTimes(2);

    list.mockResolvedValueOnce(page([second]) as never);
    await fireEvent.press(screen.getByText('Try again'));
    expect(await screen.findByText(second.title)).toBeOnTheScreen();
    expect(list).toHaveBeenLastCalledWith(
      { limit: 20, cursor: 'c2' },
      expect.anything(),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(announced()).toEqual([
      'Couldn’t load more notifications',
      '1 more loaded',
    ]);
  });

  it('marks a selection read or archives it, then clears it', async () => {
    const [a, b, c] = [note(), note(), note()];
    list.mockResolvedValue(page([a, b, c]) as never);
    jest
      .mocked(notificationsControllerMarkManyReadV1)
      .mockResolvedValue(written(1) as never);
    jest
      .mocked(notificationsControllerArchiveV1)
      .mockResolvedValue(written(1) as never);
    await renderFeed();

    await fireEvent.press(await screen.findByLabelText(`Select ${a.title}`));
    await fireEvent.press(screen.getByLabelText(`Select ${c.title}`));
    const toolbar = screen.getByLabelText('Selected notifications');
    expect(within(toolbar).getByText('2 selected')).toBeOnTheScreen();

    await act(() => fireEvent.press(within(toolbar).getByText('Mark as read')));
    expect(notificationsControllerMarkManyReadV1).toHaveBeenCalledWith({
      ids: [a.id, c.id],
    });
    expect(screen.queryByLabelText('Selected notifications')).toBeNull();

    await fireEvent.press(screen.getByLabelText(`Select ${b.title}`));
    await act(() =>
      fireEvent.press(
        within(screen.getByLabelText('Selected notifications')).getByText(
          'Archive',
        ),
      ),
    );
    expect(notificationsControllerArchiveV1).toHaveBeenCalledWith(b.id, {});
    expect(screen.queryByLabelText('Selected notifications')).toBeNull();
  });

  it(`holds a selection at ${MAX_SELECTION}, saying so`, async () => {
    const items = Array.from({ length: MAX_SELECTION + 1 }, () => note());
    list.mockResolvedValue(page(items) as never);
    await renderFeed();
    await screen.findByText(items[0].title);

    for (const item of items.slice(0, MAX_SELECTION)) {
      await fireEvent.press(screen.getByLabelText(`Select ${item.title}`));
    }
    expect(screen.getByText(`${MAX_SELECTION} selected`)).toBeOnTheScreen();
    expect(
      screen.getByText(`You can select up to ${MAX_SELECTION} at a time.`),
    ).toBeOnTheScreen();
    expect(
      screen.getByLabelText(`Select ${items[MAX_SELECTION].title}`),
    ).toBeDisabled();
    expect(screen.getByLabelText(`Select ${items[0].title}`)).toBeEnabled();
  });

  it('drops the selection when the filters change', async () => {
    const reply = note();
    list.mockResolvedValue(page([reply]) as never);
    await renderFeed();

    await fireEvent.press(
      await screen.findByLabelText(`Select ${reply.title}`),
    );
    expect(screen.getByLabelText('Selected notifications')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Show archived'));
    expect(screen.queryByLabelText('Selected notifications')).toBeNull();
    expect(list).toHaveBeenLastCalledWith(
      { limit: 20, includeArchived: true, cursor: undefined },
      expect.anything(),
    );
    // The new filter's fetch, answered, reaches the feed inside act.
    await settled();
  });
});
