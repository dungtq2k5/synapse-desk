import {
  ApiError,
  setDefaultFetcher,
  useTicketsControllerGetByNumberV1,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import { router } from 'expo-router';
import { AccessibilityInfo } from 'react-native';
import { RequestList } from './request-list';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  useTicketsControllerGetByNumberV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn() },
}));
let mockPermissions: string[] = [];
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: { status: 'signed-in', me: { permissionCodes: mockPermissions } },
  }),
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const ticket = (over: Partial<TicketResponseDto> = {}) =>
  ({
    id: 't1',
    ticketNumber: 1042,
    title: 'Remote equipment allowance',
    status: 'OPEN',
    source: 'WEB',
    unreadCount: 0,
    updatedAt: new Date().toISOString(),
    ...over,
  }) as TicketResponseDto;

const byNumber = jest.mocked(useTicketsControllerGetByNumberV1);

/** The most the gateway takes as a page's `limit`; more is a 400. */
const GATEWAY_MAX_LIMIT = 100;

/** Every request the server holds, newest activity first. */
let stored: TicketResponseDto[] = [];
/** The pages the server fails on, until taken out. */
const failing = new Set<number>();
/** The query of each list request sent, in order. */
let sent: Record<string, string>[] = [];
/** How many list requests have no answer yet. */
let onTheWay = 0;

/** Answers a list request as the gateway does: one page of `stored`. */
setDefaultFetcher(async <T,>(url: string): Promise<T> => {
  const query = Object.fromEntries(
    new URL(url, 'http://gateway.test').searchParams,
  );
  sent.push(query);
  // Long enough on its way for the list to draw that it's loading.
  onTheWay += 1;
  await new Promise((done) => setTimeout(done, 5));
  onTheWay -= 1;
  const [number, limit] = [Number(query.page), Number(query.limit)];
  if (limit > GATEWAY_MAX_LIMIT) throw new ApiError(400, null);
  if (failing.has(number)) throw new ApiError(500, null);
  const items = stored.slice((number - 1) * limit, number * limit);
  return {
    data: {
      items,
      meta: {
        totalItems: stored.length,
        itemCount: items.length,
        itemsPerPage: limit,
        totalPages: Math.ceil(stored.length / limit),
        currentPage: number,
      },
    },
  } as T;
});

/** `count` requests, #1 first. */
const requests = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    ticket({ id: `t${index + 1}`, ticketNumber: index + 1 }),
  );

/** The query of the last list request. */
const params = () => sent.at(-1);
/** The pages asked for, in order. */
const pages = () => sent.map((query) => Number(query.page));
/** The numbers of the requests in the list, on screen or scrolled off. */
const listed = () =>
  (screen.getByTestId('request-list').props.data as TicketResponseDto[]).map(
    (item) => item.ticketNumber,
  );

/**
 * Lets the server's answers reach the list: one page's arrival can ask for the
 * next, so it ends with a turn that began and ended with nothing on its way
 * and sent nothing. However slow the machine, no answer is left behind.
 */
const settled = async () => {
  let quiet = false;
  while (!quiet) {
    const before = sent.length;
    const idle = onTheWay === 0;
    await act(() => new Promise((done) => setTimeout(done, 10)));
    quiet = idle && onTheWay === 0 && sent.length === before;
    if (sent.length > 50) throw new Error('The list never stops asking');
  }
};

/** The list in a fresh cache, its first page answered. */
async function renderList() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  await render(
    <QueryClientProvider client={queryClient}>
      <RequestList />
    </QueryClientProvider>,
  );
  await settled();
  return queryClient;
}

/** Scrolls to the end of the list. */
async function scrollToEnd() {
  await fireEvent(screen.getByTestId('request-list'), 'endReached');
  await settled();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPermissions = [];
  stored = [ticket()];
  failing.clear();
  sent = [];
  byNumber.mockReturnValue({ data: undefined, isError: false } as never);
});

describe('RequestList', () => {
  // Each render of the list schedules its own cells update a batching period
  // later, cleared when the list unmounts. The automatic cleanup yields outside
  // act before it unmounts, where an update that came due would warn; this
  // unmounts each row's list first, inside act, before anything yields.
  afterEach(() => cleanup());

  it('lists the requests, newest activity first, a web one as "Web form"', async () => {
    await renderList();

    expect(params()).toEqual({
      page: '1',
      limit: '20',
      sortBy: 'updatedAt',
      sortOrder: 'DESC',
    });
    expect(screen.getByText('1 request')).toBeOnTheScreen();
    expect(screen.getByText('Web form')).toBeOnTheScreen();

    await fireEvent.press(
      screen.getByLabelText('#1042 Remote equipment allowance'),
    );
    expect(router.push).toHaveBeenCalledWith('/tickets/t1');
  });

  it('offers a question from New request, and a ticket with ticket.create', async () => {
    await renderList();
    await fireEvent.press(screen.getByTestId('new-request'));
    const sheet = screen.getByLabelText('New request');
    expect(within(sheet).queryByText('Open a ticket')).toBeNull();
    await fireEvent.press(within(sheet).getByText('Ask a question'));
    expect(router.navigate).toHaveBeenCalledWith('/');
  });

  it('opens a ticket from New request when allowed', async () => {
    mockPermissions = ['ticket.create'];
    await renderList();
    await fireEvent.press(screen.getByTestId('new-request'));
    await fireEvent.press(
      within(screen.getByLabelText('New request')).getByText('Open a ticket'),
    );
    expect(router.push).toHaveBeenCalledWith('/new-ticket');
  });

  it('searches once typing pauses, saying how many match', async () => {
    await renderList();

    await fireEvent.changeText(
      screen.getByTestId('search-requests'),
      ' allowance ',
    );
    await waitFor(() =>
      expect(params()).toMatchObject({ searchTerm: 'allowance' }),
    );
    await settled();
    expect(screen.getByText('1 request match')).toBeOnTheScreen();
  });

  it('finds a request by its number rather than searching for it', async () => {
    byNumber.mockReturnValue({
      data: {
        data: ticket({ id: 't9', ticketNumber: 1051, title: 'Charger' }),
      },
      isError: false,
    } as never);
    await renderList();

    await fireEvent.changeText(screen.getByTestId('search-requests'), '#1051');
    expect(byNumber).toHaveBeenLastCalledWith(1051, expect.anything());
    await fireEvent.press(screen.getByLabelText('Go to #1051, Charger'));
    expect(router.push).toHaveBeenCalledWith('/tickets/t9');
    // Not sent as a search.
    await act(() => new Promise((done) => setTimeout(done, 350)));
    expect(params()).not.toHaveProperty('searchTerm');
  });

  it('says when no request has that number', async () => {
    byNumber.mockReturnValue({ data: undefined, isError: true } as never);
    await renderList();

    await fireEvent.changeText(screen.getByTestId('search-requests'), '99999');
    expect(screen.getByText('No ticket #99999')).toBeOnTheScreen();
  });

  it('filters by status in a sheet, and back to all', async () => {
    await renderList();

    await fireEvent.press(screen.getByTestId('status-filter'));
    const sheet = screen.getByLabelText('Status');
    expect(
      within(sheet)
        .getAllByRole('radio')
        .map((option) => within(option).getByText(/./).props.children),
    ).toEqual([
      'All',
      'New',
      'Open',
      'Pending agent',
      'Escalated',
      'Resolved',
      'Closed',
    ]);
    await fireEvent.press(within(sheet).getByText('Resolved'));
    await settled();
    expect(params()).toMatchObject({ status: 'RESOLVED' });
    expect(screen.getByTestId('status-filter')).toHaveProp(
      'accessibilityLabel',
      'Status: Resolved',
    );

    await fireEvent.press(screen.getByTestId('status-filter'));
    await fireEvent.press(
      within(screen.getByLabelText('Status')).getByText('All'),
    );
    await settled();
    expect(params()).not.toHaveProperty('status');
  });

  it('sorts by design 02’s columns, in a sheet', async () => {
    await renderList();
    expect(screen.getByTestId('sort')).toHaveProp(
      'accessibilityLabel',
      'Sort: Last updated',
    );

    await fireEvent.press(screen.getByTestId('sort'));
    const sheet = screen.getByLabelText('Sort');
    expect(
      within(sheet)
        .getAllByRole('radio')
        .map((option) => within(option).getByText(/./).props.children),
    ).toEqual([
      'Last updated',
      'Created',
      'Resolved',
      'Priority',
      'Status',
      'Ticket number',
    ]);
    await fireEvent.press(within(sheet).getByText('Created'));
    await settled();
    expect(params()).toMatchObject({ sortBy: 'createdAt', sortOrder: 'DESC' });
    expect(screen.getByTestId('sort')).toHaveProp(
      'accessibilityLabel',
      'Sort: Created',
    );
  });

  it('loads a page at each scroll to the end, past a hundred requests', async () => {
    stored = requests(110);
    await renderList();
    expect(listed()).toHaveLength(20);

    for (let scroll = 0; scroll < 5; scroll += 1) await scrollToEnd();
    expect(listed()).toEqual(stored.map((item) => item.ticketNumber));
    expect(pages()).toEqual([1, 2, 3, 4, 5, 6]);

    // The end: nothing more to ask for.
    await scrollToEnd();
    expect(pages()).toHaveLength(6);
  });

  it('keeps what’s loaded when a page fails, and tries that page again', async () => {
    stored = requests(45);
    failing.add(2);
    await renderList();
    await scrollToEnd();

    expect(
      screen.getByText('Couldn’t load more requests. Try again in a moment.'),
    ).toBeOnTheScreen();
    expect(listed()).toHaveLength(20);
    // Scrolling doesn't repeat it; the button does.
    await scrollToEnd();
    expect(pages()).toEqual([1, 2]);

    failing.clear();
    await fireEvent.press(screen.getByText('Try again'));
    await settled();
    expect(pages()).toEqual([1, 2, 2]);
    expect(listed()).toHaveLength(40);
    expect(screen.queryByText(/Couldn’t load more/)).toBeNull();
  });

  it('reads the first page again on a pull, and only that one', async () => {
    stored = requests(45);
    await renderList();
    await scrollToEnd();
    expect(listed()).toHaveLength(40);

    stored = [ticket({ id: 'new', ticketNumber: 99 }), ...stored];
    await act(() =>
      screen.getByTestId('request-list').props.refreshControl.props.onRefresh(),
    );
    await settled();
    expect(pages()).toEqual([1, 2, 1]);
    expect(listed()).toHaveLength(20);
    expect(listed()[0]).toBe(99);
    await scrollToEnd();
    expect(pages()).toEqual([1, 2, 1, 2]);
  });

  it('shows a request once when it moved to the next page between two loads', async () => {
    stored = requests(30);
    await renderList();
    stored = [ticket({ id: 'new', ticketNumber: 99 }), ...stored];
    await scrollToEnd();

    expect(listed()).toEqual(requests(30).map((item) => item.ticketNumber));
  });

  it('still loads the next page when the list is read again meanwhile', async () => {
    stored = requests(45);
    const queryClient = await renderList();
    // A change on the socket reads the list again, which drops a page on its way.
    await act(() => {
      void fireEvent(screen.getByTestId('request-list'), 'endReached');
      void queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] });
    });
    await settled();
    expect(listed()).toHaveLength(40);
    expect(pages().filter((page) => page === 1)).toHaveLength(2);
    expect(pages().at(-1)).toBe(2);
  });

  it('asks only for the first page of a new status, though the old list’s end was reached', async () => {
    stored = requests(110);
    await renderList();
    await scrollToEnd();
    sent = [];

    await fireEvent.press(screen.getByTestId('status-filter'));
    await fireEvent.press(
      within(screen.getByLabelText('Status')).getByText('Open'),
    );
    // The old list is still on screen while the new one is on its way.
    await scrollToEnd();
    expect(pages()).toEqual([1]);
  });

  it('starts from the first page when the status or the sort changes', async () => {
    stored = requests(45);
    await renderList();
    await scrollToEnd();
    expect(params()).toMatchObject({ page: '2' });

    await fireEvent.press(screen.getByTestId('status-filter'));
    await fireEvent.press(
      within(screen.getByLabelText('Status')).getByText('Open'),
    );
    await settled();
    expect(params()).toMatchObject({ page: '1', status: 'OPEN' });

    await scrollToEnd();
    await fireEvent.press(screen.getByTestId('sort'));
    await fireEvent.press(
      within(screen.getByLabelText('Sort')).getByText('Priority'),
    );
    await settled();
    expect(params()).toMatchObject({ page: '1', sortBy: 'priority' });
  });

  it('says when nothing matches, and clears the search and the filters', async () => {
    stored = [];
    await renderList();
    await fireEvent.press(screen.getByTestId('status-filter'));
    await fireEvent.press(
      within(screen.getByLabelText('Status')).getByText('Closed'),
    );
    await settled();
    await fireEvent.changeText(screen.getByTestId('search-requests'), 'zzz');

    expect(screen.getByText('No requests match')).toBeOnTheScreen();
    expect(
      screen.getByText('Try another search, or clear the filters.'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Clear filters'));
    await settled();
    expect(params()).not.toHaveProperty('status');
    expect(params()).not.toHaveProperty('searchTerm');
    expect(screen.getByTestId('search-requests')).toHaveProp('value', '');
  });

  it('with no requests, offers a question, and a ticket when allowed', async () => {
    stored = [];
    mockPermissions = ['ticket.create'];
    await renderList();

    expect(screen.getByText('No requests yet')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Open a ticket'));
    expect(router.push).toHaveBeenCalledWith('/new-ticket');
  });

  it('says it couldn’t load, and tries again', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    failing.add(1);
    await renderList();

    expect(screen.getByText('Couldn’t load your requests')).toBeOnTheScreen();
    expect(announce.mock.calls).toEqual([
      [
        'Couldn’t load your requests. Something went wrong on our side. Try again in a moment.',
      ],
    ]);
    failing.clear();
    await fireEvent.press(screen.getByText('Try again'));
    await settled();
    expect(screen.getByText('1 request')).toBeOnTheScreen();
  });
});
