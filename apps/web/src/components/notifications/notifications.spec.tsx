import { MAX_SELECTION } from '@synapsedesk/client-logic';
import type { NotificationResponseDto } from '@synapsedesk/api-client';
import { REALTIME_EVENTS } from '@synapsedesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  render,
  screen,
  waitFor,
  within,
  fireEvent,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { useLeaveGuard } from '@/hooks/use-leave-guard';
import { toast, Toaster } from 'sonner';
import { RealtimeProvider } from '@/components/realtime/realtime-provider';
import { TooltipProvider } from '@/components/ui/tooltip';
import { fail, ok, stubApi, type Reply } from '@/test/api';
import { lastSocket } from '@/test/socket';
import { NotificationBell } from './bell';
import { NotificationFeed } from './feed';
import { NotificationPreferences } from './preferences';
import { NotificationsLive } from './store';

jest.mock('socket.io-client', () => jest.requireActual('@/test/socket'));
let pathname = '/tickets';
const push = jest.fn();
jest.mock('next/navigation', () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push }),
}));

const NOW = Date.now();
const notification = (
  over: Partial<NotificationResponseDto> = {},
): NotificationResponseDto => ({
  id: 'n1',
  organizationId: 'o1',
  type: 'ticket.assigned',
  priority: 'HIGH',
  title: 'Jordan Lee assigned #1051 to you',
  body: 'Does the allowance reset in January?',
  data: { ticketId: 't1051', ticketNumber: 1051 },
  actionUrl: '/tickets/1051',
  actorId: 'jordan',
  resourceType: 'TICKET',
  resourceId: 't1051',
  groupKey: null,
  groupCount: 1,
  readAt: null,
  archivedAt: null,
  // Now, not minutes ago: just after midnight that's yesterday, not Today.
  createdAt: new Date(NOW).toISOString(),
  ...over,
});

const ME = (codes: string[], user: object = {}) =>
  ok({
    user: {
      id: 'maya',
      fullName: 'Maya Chen',
      email: 'maya@acme.test',
      isPhoneVerified: true,
      ...user,
    },
    permissionCodes: codes,
    departmentIds: [],
  });

function show(
  ui: ReactNode,
  routes: Parameters<typeof stubApi>[0],
  { connected = true } = {},
) {
  const calls = stubApi({
    'GET /api/v1/users/me': ME(['ticket.read.all']),
    'GET /api/v1/users': ok({ items: [], meta: {} }),
    ...routes,
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RealtimeProvider>
        <TooltipProvider>
          <NotificationsLive />
          {ui}
          <Toaster />
        </TooltipProvider>
      </RealtimeProvider>
    </QueryClientProvider>,
  );
  const socket = lastSocket();
  if (connected) act(() => socket.receive(REALTIME_EVENTS.connectionReady));
  return { calls, socket, user: userEvent.setup() };
}

const posts = (calls: ReturnType<typeof stubApi>, path: string) =>
  calls.filter(({ method, url }) => method === 'POST' && url.endsWith(path));

beforeAll(() => {
  window.matchMedia = ((media: string) => ({
    matches: false,
    media,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  pathname = '/tickets';
  push.mockReset();
  // Sonner's toasts are global, and a HIGH one never times out.
  act(() => {
    toast.dismiss();
  });
});

describe('the bell', () => {
  const bell = () => screen.getByRole('button', { name: /^Notifications/ });

  it('wears the server’s count: “99+” past 99, nothing at 0', async () => {
    let count = 120;
    show(<NotificationBell />, {
      'GET /api/v1/notifications/unread-count': () => ok({ count }),
    });
    await waitFor(() =>
      expect(bell()).toHaveAccessibleName('Notifications, 120 unread'),
    );
    expect(bell()).toHaveTextContent('99+');
    count = 0;
  });

  it('follows the socket’s count, and refetches it on a new one, never counting itself', async () => {
    let count = 4;
    const { socket } = show(<NotificationBell />, {
      'GET /api/v1/notifications/unread-count': () => ok({ count }),
      'GET /api/v1/notifications': ok({
        items: [],
        nextCursor: null,
        hasMore: false,
      }),
    });
    await waitFor(() =>
      expect(bell()).toHaveAccessibleName('Notifications, 4 unread'),
    );

    act(() =>
      socket.receive(REALTIME_EVENTS.notificationUnreadCount, { count: 1 }),
    );
    await waitFor(() =>
      expect(bell()).toHaveAccessibleName('Notifications, 1 unread'),
    );

    // A new one doesn't add one here: the count is fetched again.
    count = 7;
    act(() =>
      socket.receive(REALTIME_EVENTS.notificationNew, {
        ...payload(),
        priority: 'NORMAL',
      }),
    );
    await waitFor(() =>
      expect(bell()).toHaveAccessibleName('Notifications, 7 unread'),
    );

    act(() =>
      socket.receive(REALTIME_EVENTS.notificationUnreadCount, { count: 0 }),
    );
    await waitFor(() => expect(bell()).toHaveAccessibleName('Notifications'));
    expect(bell()).not.toHaveTextContent(/\d/);
  });

  it('reads the count and the list again when the socket is back, not on the first connection', async () => {
    let count = 0;
    const { calls, socket } = show(
      <NotificationFeed />,
      {
        'GET /api/v1/notifications/unread-count': () => ok({ count }),
        'GET /api/v1/notifications': ok({
          items: [notification()],
          nextCursor: null,
          hasMore: false,
        }),
      },
      { connected: false },
    );
    const asked = (path: RegExp) =>
      calls.filter(({ url }) => path.test(url)).length;
    const counts = () => asked(/\/notifications\/unread-count$/);
    const lists = () => asked(/\/notifications\?/);
    // Connected once both have loaded: before that, a second fetch would join
    // the first and not show.
    expect(await screen.findByText('0 unread')).toBeInTheDocument();
    await screen.findByText('Jordan Lee assigned #1051 to you');
    act(() => socket.receive(REALTIME_EVENTS.connectionReady));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect([counts(), lists()]).toEqual([1, 1]);

    count = 1;
    act(() => socket.receive('disconnect', 'transport close'));
    act(() => socket.receive(REALTIME_EVENTS.connectionReady));

    expect(
      await screen.findByRole('button', { name: 'Mark all as read' }),
    ).toBeInTheDocument();
    await waitFor(() => expect([counts(), lists()]).toEqual([2, 2]));
  });

  it('keeps the newest count, whichever way it arrives', async () => {
    // A refetch, an answer and a push travel separately, so an older count
    // can arrive after a newer one: the server's time of counting decides.
    const T1 = '2026-10-24T10:00:00.000001Z';
    const T2 = '2026-10-24T10:00:00.000002Z';
    const T3 = '2026-10-24T10:00:00.000003Z';
    let answer = { count: 4, countedAt: T2 };
    const { socket, calls } = show(<NotificationBell />, {
      'GET /api/v1/notifications/unread-count': () => ok(answer),
      'GET /api/v1/notifications': ok({
        items: [],
        nextCursor: null,
        hasMore: false,
      }),
    });
    await waitFor(() =>
      expect(bell()).toHaveAccessibleName('Notifications, 4 unread'),
    );

    // Older than what's held: dropped. The cache tells the bell on a
    // scheduled tick, so give it one before saying it stayed.
    act(() =>
      socket.receive(REALTIME_EVENTS.notificationUnreadCount, {
        count: 1,
        countedAt: T1,
      }),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(bell()).toHaveAccessibleName('Notifications, 4 unread');

    // Newer: taken.
    act(() =>
      socket.receive(REALTIME_EVENTS.notificationUnreadCount, {
        count: 1,
        countedAt: T3,
      }),
    );
    await waitFor(() =>
      expect(bell()).toHaveAccessibleName('Notifications, 1 unread'),
    );

    // A refetch that counted before that push: dropped too.
    answer = { count: 2, countedAt: T2 };
    const fetched = () =>
      calls.filter(({ url }) => url.endsWith('/notifications/unread-count'))
        .length;
    const before = fetched();
    act(() =>
      socket.receive(REALTIME_EVENTS.notificationNew, {
        ...payload(),
        priority: 'NORMAL',
      }),
    );
    await waitFor(() => expect(fetched()).toBeGreaterThan(before));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(bell()).toHaveAccessibleName('Notifications, 1 unread');
  });

  it('opens the latest; opening one marks it read, and the badge takes the server’s answer', async () => {
    const { calls, user } = show(<NotificationBell />, {
      'GET /api/v1/notifications/unread-count': ok({ count: 40 }),
      'GET /api/v1/notifications': ok({
        items: [
          notification(),
          notification({
            id: 'n2',
            type: 'billing.payment_failed',
            priority: 'CRITICAL',
            title: 'A payment failed',
            actorId: null,
            actionUrl: 'https://evil.example/pay',
          }),
        ],
        nextCursor: null,
        hasMore: false,
      }),
      'POST /api/v1/notifications/n1/read': ok({
        updated: 1,
        unreadCount: 39,
        countedAt: '2026-12-23T10:00:00.123456Z',
      }),
      'POST /api/v1/notifications/read': ok({
        updated: 39,
        unreadCount: 0,
        countedAt: '2026-12-23T10:00:01.000000Z',
      }),
    });
    await user.click(
      await screen.findByRole('button', { name: /^Notifications/ }),
    );

    // Opening lands on the panel's heading, before the list.
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: 'Notifications', level: 2 }),
      ).toHaveFocus(),
    );
    const item = await screen.findByRole('link', {
      name: /^Jordan Lee assigned #1051 to you , Unread, .*High priority$/,
    });
    // A ticket by number, marked as coming from a notification.
    expect(item).toHaveAttribute('href', '/tickets/1051?from=notification');
    // An off-site actionUrl opens nothing.
    expect(
      screen.getByRole('button', { name: /^A payment failed.*, Unread, / }),
    ).toBeInTheDocument();
    expect(screen.getByText('Critical')).toBeInTheDocument();

    // The click marks it read; where it goes is the `href` asserted above.
    // jsdom can't navigate (it reports so through `console.error`), so the
    // link's own default action is stopped and the app's handler still runs.
    item.addEventListener('click', (event) => event.preventDefault());
    await user.click(item);
    await waitFor(() =>
      expect(bell()).toHaveAccessibleName('Notifications, 39 unread'),
    );

    // Everything up to the count on the badge, not the ten this panel loaded.
    await user.click(screen.getByRole('button', { name: /^Notifications/ }));
    await user.click(
      await screen.findByRole('button', { name: 'Mark all as read' }),
    );
    await waitFor(() =>
      expect(posts(calls, '/notifications/read')[0]?.body).toEqual({
        all: true,
        before: '2026-12-23T10:00:00.123456Z',
      }),
    );
    await waitFor(() => expect(bell()).toHaveAccessibleName('Notifications'));
    expect(
      screen.queryByRole('button', { name: 'Mark all as read' }),
    ).toBeNull();
  });
});

function payload(over: object = {}) {
  return {
    organizationId: 'o1',
    recipientId: 'maya',
    notificationId: 'n9',
    type: 'ticket.assigned',
    priority: 'HIGH',
    title: 'Jordan Lee assigned #1052 to you',
    body: 'Laptop won’t connect to the office Wi-Fi',
    data: { ticketId: 't1052', ticketNumber: 1052 },
    actionUrl: '/tickets/1052',
    groupKey: null,
    groupCount: 1,
    occurredAt: new Date().toISOString(),
    ...over,
  };
}

describe('live', () => {
  const routes = {
    'GET /api/v1/notifications/unread-count': ok({ count: 1 }),
  };

  it('toasts a new one, with Open; one toast per group, updated in place', async () => {
    const { socket } = show(null, routes);
    act(() => socket.receive(REALTIME_EVENTS.notificationNew, payload()));
    expect(
      await screen.findByText('Jordan Lee assigned #1052 to you'),
    ).toBeInTheDocument();
    expect(screen.getByText('High priority')).toBeInTheDocument();

    const reply = (count: number) =>
      payload({
        type: 'ticket.message_created',
        priority: 'NORMAL',
        notificationId: 'g1',
        groupKey: 'ticket:t1042:replies',
        title: `${count} new replies on #1042`,
      });
    act(() => socket.receive(REALTIME_EVENTS.notificationNew, reply(3)));
    expect(
      await screen.findByText('3 new replies on #1042'),
    ).toBeInTheDocument();
    act(() => socket.receive(REALTIME_EVENTS.notificationUpdated, reply(4)));
    expect(
      await screen.findByText('4 new replies on #1042'),
    ).toBeInTheDocument();
    expect(screen.queryByText('3 new replies on #1042')).toBeNull();
  });

  describe('a toast’s Open on a page with something to lose', () => {
    function Unsaved() {
      const { pending, stay, leave, linkGone } = useLeaveGuard(true);
      return (
        <>
          <p>{pending ? `Leave for ${pending}?` : 'Unsaved'}</p>
          <button onClick={stay}>Stay</button>
          <button onClick={leave}>Leave</button>
          <button onClick={() => (gone = linkGone())}>Gone?</button>
        </>
      );
    }
    let gone: boolean | undefined;
    const title = 'Jordan Lee assigned #1052 to you';
    const pressed = async () => {
      const shown = show(<Unsaved />, {
        ...routes,
        'POST /api/v1/notifications/read': ok({ updated: 1 }),
      });
      act(() =>
        shown.socket.receive(REALTIME_EVENTS.notificationNew, payload()),
      );
      const open = await screen.findByRole('link', { name: 'Open' });
      const to = open.getAttribute('href')!;
      expect(to).toMatch(/^\/tickets\//);
      // The click alone: jsdom has no pointer capture, which Sonner's swipe takes.
      fireEvent.click(open);
      expect(screen.getByText(`Leave for ${to}?`)).toBeInTheDocument();
      // Out of the dialog's way.
      await waitFor(() => expect(screen.queryByText(title)).toBeNull());
      return { ...shown, to };
    };
    const writes = (calls: ReturnType<typeof stubApi>) =>
      calls.filter(({ method }) => method !== 'GET');

    it('**makes way at once, and staying leaves it unread**', async () => {
      const { calls, user } = await pressed();
      await user.click(screen.getByRole('button', { name: 'Stay' }));
      await user.click(screen.getByRole('button', { name: 'Gone?' }));

      expect(gone).toBe(true);
      expect(writes(calls)).toEqual([]);
      expect(push).not.toHaveBeenCalled();
    });

    it('**leaving goes there and marks it read**, though the toast has gone', async () => {
      const { calls, user, to } = await pressed();
      await user.click(screen.getByRole('button', { name: 'Leave' }));

      expect(push.mock.calls).toEqual([[to]]);
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
    });
  });

  it('says nothing about the ticket on screen', async () => {
    pathname = '/tickets/00000000-0000-0000-0000-000000001052';
    const { socket } = show(null, routes);
    act(() =>
      socket.receive(
        REALTIME_EVENTS.notificationNew,
        payload({
          data: {
            ticketId: '00000000-0000-0000-0000-000000001052',
            ticketNumber: 1052,
          },
        }),
      ),
    );
    // Waited inside `act`: the live feed and the toaster update meanwhile, and
    // an update outside it is the warning a flaky row starts from.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText('Jordan Lee assigned #1052 to you')).toBeNull();
  });

  it('a group that grew after its toast went shows none', async () => {
    const { socket } = show(null, routes);
    act(() =>
      socket.receive(
        REALTIME_EVENTS.notificationUpdated,
        payload({ groupKey: 'g', title: '5 new replies on #1042' }),
      ),
    );
    // Waited inside `act`: the live feed and the toaster update meanwhile, and
    // an update outside it is the warning a flaky row starts from.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText('5 new replies on #1042')).toBeNull();
  });
});

describe('all notifications', () => {
  const page = (items: NotificationResponseDto[], nextCursor: string | null) =>
    ok({ items, nextCursor, hasMore: nextCursor !== null });

  it('by day, with Load more by cursor, and bulk read and archive', async () => {
    const { calls, user } = show(<NotificationFeed />, {
      'GET /api/v1/notifications/unread-count': ok({ count: 2 }),
      'GET /api/v1/notifications': (_, url) =>
        url.includes('cursor=c2')
          ? page(
              [
                notification({
                  id: 'n3',
                  title: '#1037 was reassigned to Sam Okafor',
                  createdAt: '2026-10-11T09:00:00Z',
                }),
              ],
              null,
            )
          : page(
              [
                notification(),
                notification({
                  id: 'n2',
                  title: '#1042 was escalated',
                  createdAt: new Date(NOW - 26 * 3_600_000).toISOString(),
                }),
              ],
              'c2',
            ),
      'POST /api/v1/notifications/read': ok({ updated: 2, unreadCount: 0 }),
      'POST /api/v1/notifications/n1/archive': ok({
        updated: 1,
        unreadCount: 0,
      }),
      'POST /api/v1/notifications/n2/archive': ok({
        updated: 1,
        unreadCount: 0,
      }),
    });

    expect(
      await screen.findByRole('heading', { name: 'Today' }),
    ).toBeInTheDocument();
    expect(screen.getByText('2 unread')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(
      await screen.findByText('#1037 was reassigned to Sam Okafor'),
    ).toBeInTheDocument();
    expect(screen.getByText('That’s everything.')).toBeInTheDocument();

    await user.click(
      screen.getByRole('checkbox', {
        name: 'Select Jordan Lee assigned #1051 to you',
      }),
    );
    await user.click(
      screen.getByRole('checkbox', { name: 'Select #1042 was escalated' }),
    );
    const toolbar = screen.getByRole('toolbar');
    expect(toolbar).toHaveTextContent('2 selected');
    await user.click(within(toolbar).getByRole('button', { name: 'Archive' }));
    // No bulk archive route: one request per item.
    await waitFor(() => {
      expect(posts(calls, '/n1/archive')).toHaveLength(1);
      expect(posts(calls, '/n2/archive')).toHaveLength(1);
    });
    await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull());
    expect(MAX_SELECTION).toBe(50);
  });

  it('offers Mark all as read by the server’s count, not by the rows loaded', async () => {
    const countedAt = '2026-12-23T10:00:00.123456Z';
    const { calls, user } = show(<NotificationFeed />, {
      'GET /api/v1/notifications/unread-count': ok({ count: 3, countedAt }),
      'GET /api/v1/notifications': page(
        [notification({ readAt: new Date(NOW).toISOString() })],
        'c2',
      ),
      'POST /api/v1/notifications/read': ok({
        updated: 3,
        unreadCount: 0,
        countedAt: '2026-12-23T10:00:01.000000Z',
      }),
    });

    await user.click(
      await screen.findByRole('button', { name: 'Mark all as read' }),
    );

    await waitFor(() =>
      expect(posts(calls, '/notifications/read')[0]?.body).toEqual({
        all: true,
        before: countedAt,
      }),
    );
    expect(await screen.findByText('0 unread')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Mark all as read' }),
    ).toBeNull();
  });

  describe('Load more', () => {
    const regions = () => {
      document.body.insertAdjacentHTML(
        'beforeend',
        '<div id="announcer-polite"></div><div id="announcer-assertive"></div>',
      );
      return {
        polite: () => document.getElementById('announcer-polite')!,
        assertive: () => document.getElementById('announcer-assertive')!,
      };
    };
    afterEach(() => {
      document.getElementById('announcer-polite')?.remove();
      document.getElementById('announcer-assertive')?.remove();
    });

    it('announces how many more it loaded', async () => {
      const said = regions();
      const { user } = show(<NotificationFeed />, {
        'GET /api/v1/notifications/unread-count': ok({ count: 0 }),
        'GET /api/v1/notifications': (_, url) =>
          url.includes('cursor=c2')
            ? page(
                [
                  notification({ id: 'n3', title: 'Third' }),
                  notification({ id: 'n4', title: 'Fourth' }),
                ],
                null,
              )
            : page([notification()], 'c2'),
      });

      await user.click(
        await screen.findByRole('button', { name: 'Load more' }),
      );

      await waitFor(() =>
        expect(said.polite()).toHaveTextContent('2 more loaded'),
      );
    });

    it('says the list couldn’t be loaded when that reload fails too', async () => {
      let firstPages = 0;
      const { user } = show(<NotificationFeed />, {
        'GET /api/v1/notifications/unread-count': ok({ count: 0 }),
        'GET /api/v1/notifications': (_, url) => {
          if (url.includes('cursor=')) {
            return fail(400, 'The cursor is not one this feed issued!');
          }
          firstPages += 1;
          return firstPages === 1
            ? page([notification({ id: 'n1', title: 'First page' })], 'c2')
            : fail(503, 'Down');
        },
      });
      await screen.findByText('First page');
      await user.click(screen.getByRole('button', { name: 'Load more' }));

      expect(
        await screen.findByText('Couldn’t load more notifications'),
      ).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent('reloaded from the top');
    });

    it('**a cursor the feed refuses (400) reloads from the top and replaces the list**, without duplicates', async () => {
      const said = regions();
      let firstPages = 0;
      const { calls, user } = show(<NotificationFeed />, {
        'GET /api/v1/notifications/unread-count': ok({ count: 0 }),
        'GET /api/v1/notifications': (_, url) => {
          if (url.includes('cursor=')) {
            return fail(400, 'The cursor is not one this feed issued!');
          }
          firstPages += 1;
          return firstPages === 1
            ? page(
                [notification({ id: 'n1', title: 'Older first page' })],
                'c2',
              )
            : page(
                [notification({ id: 'n9', title: 'Fresh first page' })],
                'c9',
              );
        },
      });

      await screen.findByText('Older first page');
      await user.click(screen.getByRole('button', { name: 'Load more' }));

      expect(await screen.findByText('Fresh first page')).toBeInTheDocument();
      expect(screen.queryByText('Older first page')).toBeNull();
      expect(screen.getAllByText('Fresh first page')).toHaveLength(1);
      await waitFor(() =>
        expect(said.polite()).toHaveTextContent(
          'The list was out of date, so it was reloaded from the top',
        ),
      );
      expect(said.polite()).not.toHaveTextContent('more loaded');
      expect(screen.queryByText('Couldn’t load more notifications')).toBeNull();
      expect(calls.filter(({ url }) => url.includes('cursor='))).toHaveLength(
        1,
      );
    });

    it('**any other failure says so, and never “more loaded”**; the list stays', async () => {
      const said = regions();
      const { user } = show(<NotificationFeed />, {
        'GET /api/v1/notifications/unread-count': ok({ count: 0 }),
        'GET /api/v1/notifications': (_, url) =>
          url.includes('cursor=c2')
            ? fail(503, 'Service unavailable!')
            : page([notification({ id: 'n1', title: 'Kept' })], 'c2'),
      });

      await screen.findByText('Kept');
      await user.click(screen.getByRole('button', { name: 'Load more' }));

      expect(
        await screen.findByText('Couldn’t load more notifications'),
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(said.assertive()).toHaveTextContent(
          'Couldn’t load more notifications. Try again in a moment.',
        ),
      );
      expect(said.polite()).not.toHaveTextContent('more loaded');
      expect(screen.getByText('Kept')).toBeInTheDocument();
    });
  });

  it('at the cap, the toolbar says so and the rest can’t be selected', async () => {
    const many = Array.from({ length: MAX_SELECTION + 1 }, (_, n) =>
      notification({ id: `n${n}`, title: `Notification ${n}` }),
    );
    const { user } = show(<NotificationFeed />, {
      'GET /api/v1/notifications/unread-count': ok({ count: many.length }),
      'GET /api/v1/notifications': page(many, null),
    });
    await screen.findByText('Notification 0');

    for (let n = 0; n < MAX_SELECTION - 1; n++) {
      await user.click(
        screen.getByRole('checkbox', { name: `Select Notification ${n}` }),
      );
    }
    const toolbar = screen.getByRole('toolbar');
    expect(toolbar).not.toHaveTextContent('You can select up to');

    await user.click(
      screen.getByRole('checkbox', {
        name: `Select Notification ${MAX_SELECTION - 1}`,
      }),
    );
    expect(toolbar).toHaveTextContent(
      `${MAX_SELECTION} selected` +
        `You can select up to ${MAX_SELECTION} at a time.`,
    );
    expect(
      screen.getByRole('checkbox', {
        name: `Select Notification ${MAX_SELECTION}`,
      }),
    ).toBeDisabled();
  }, 30_000);

  it('empty, and empty under a filter', async () => {
    const { user } = show(<NotificationFeed />, {
      'GET /api/v1/notifications/unread-count': ok({ count: 0 }),
      'GET /api/v1/notifications': page([], null),
    });
    expect(
      await screen.findByRole('heading', { name: 'No notifications yet' }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Unread only' }));
    expect(
      await screen.findByRole('heading', { name: 'No notifications match' }),
    ).toBeInTheDocument();
  });
});

describe('notification settings', () => {
  const prefs = (types: string[]) =>
    ok(
      ['*', ...types].flatMap((type) =>
        ['IN_APP', 'EMAIL', 'SMS', 'PUSH'].map((channel) => ({
          type,
          channel,
          isEnabled: channel !== 'SMS',
          digest: 'IMMEDIATE',
          source: type === '*' && channel === 'EMAIL' ? 'EXPLICIT' : 'DEFAULT',
        })),
      ),
    );
  const ALL = [
    'ticket.assigned',
    'ticket.reassigned',
    'ticket.escalated',
    'ticket.status_changed',
    'ticket.message_created',
    'quota.threshold',
    'limit.threshold',
    'billing.payment_failed',
    'billing.plan_changed',
    'webhook.endpoint_disabled',
  ];

  function settings(
    codes: string[],
    user: object,
    patch: Reply | (() => Reply),
  ) {
    return show(<NotificationPreferences />, {
      'GET /api/v1/users/me': ME(codes, user),
      'GET /api/v1/notifications/unread-count': ok({ count: 0 }),
      'GET /api/v1/notifications/preferences': prefs(ALL),
      'PATCH /api/v1/notifications/preferences': patch,
    });
  }

  it('in-app, email and SMS, never push; saves a change as it’s made', async () => {
    const { calls, user } = settings(
      ['organization.update'],
      {},
      ok({ type: 'ticket.message_created', channel: 'EMAIL' }),
    );
    const table = await screen.findByRole('table');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Type', 'In-app', 'Email', 'SMS']);
    expect(
      within(table).getByRole('rowheader', { name: /Payment failed/ }),
    ).toBeInTheDocument();
    const email = within(table).getByRole('switch', {
      name: 'New messages, Email',
    });
    expect(email).toHaveAccessibleDescription('Default');

    await user.click(email);
    await waitFor(() =>
      expect(calls.find(({ method }) => method === 'PATCH')?.body).toEqual({
        type: 'ticket.message_created',
        channel: 'EMAIL',
        isEnabled: false,
      }),
    );
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('a member sees the ticket types and the note; SMS waits for a verified phone', async () => {
    settings([], { isPhoneVerified: false }, ok({}));
    const table = await screen.findByRole('table');
    expect(
      screen.getByText('Some notifications are for administrators'),
    ).toBeInTheDocument();
    expect(
      within(table).queryByRole('rowheader', { name: /Payment failed/ }),
    ).toBeNull();
    const sms = within(table).getByRole('switch', {
      name: 'Assigned to you, SMS',
    });
    expect(sms).toBeDisabled();
    expect(sms).toHaveAccessibleDescription(
      'Verify a phone number to get texts.',
    );
  });

  it('a failed save puts the switch back, says so, and keeps focus', async () => {
    const { user } = settings(['organization.update'], {}, fail(500, 'Down'));
    const table = await screen.findByRole('table');
    const inApp = within(table).getByRole('switch', {
      name: 'Escalated, In-app',
    });
    expect(inApp).toBeChecked();

    await user.click(inApp);
    expect(
      await screen.findByText('Couldn’t save that change'),
    ).toBeInTheDocument();
    await waitFor(() => expect(inApp).toBeChecked());
    expect(inApp).toHaveFocus();
  });
});
