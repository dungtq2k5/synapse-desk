import {
  useTicketsControllerGetByNumberV1,
  useTicketsControllerListV1,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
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
import { RequestList } from './request-list';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  useTicketsControllerListV1: jest.fn(),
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

const list = jest.mocked(useTicketsControllerListV1);
const byNumber = jest.mocked(useTicketsControllerGetByNumberV1);
const refetch = jest.fn();

/** The list's answer: `items` of `total`, or an error before any. */
function answer(items: TicketResponseDto[] | null, total = items?.length ?? 0) {
  list.mockReturnValue({
    data: items ? { data: { items, meta: { totalItems: total } } } : undefined,
    isError: !items,
    isFetching: false,
    isRefetching: false,
    refetch,
  } as never);
}

/** The params of the list's last call. */
const params = () => list.mock.calls.at(-1)?.[0];

beforeEach(() => {
  jest.clearAllMocks();
  mockPermissions = [];
  answer([ticket()]);
  byNumber.mockReturnValue({ data: undefined, isError: false } as never);
});

describe('RequestList', () => {
  // Each render of the list schedules its own cells update a batching period
  // later, cleared when the list unmounts. The automatic cleanup yields outside
  // act before it unmounts, where an update that came due would warn; this
  // unmounts each row's list first, inside act, before anything yields.
  afterEach(() => cleanup());

  it('lists the requests, newest activity first, a web one as "Web form"', async () => {
    await render(<RequestList />);

    expect(params()).toEqual({
      page: 1,
      limit: 20,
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
    await render(<RequestList />);
    await fireEvent.press(screen.getByTestId('new-request'));
    const sheet = screen.getByLabelText('New request');
    expect(within(sheet).queryByText('Open a ticket')).toBeNull();
    await fireEvent.press(within(sheet).getByText('Ask a question'));
    expect(router.navigate).toHaveBeenCalledWith('/');
  });

  it('opens a ticket from New request when allowed', async () => {
    mockPermissions = ['ticket.create'];
    await render(<RequestList />);
    await fireEvent.press(screen.getByTestId('new-request'));
    await fireEvent.press(
      within(screen.getByLabelText('New request')).getByText('Open a ticket'),
    );
    expect(router.push).toHaveBeenCalledWith('/new-ticket');
  });

  it('searches once typing pauses, saying how many match', async () => {
    await render(<RequestList />);

    await fireEvent.changeText(
      screen.getByTestId('search-requests'),
      ' allowance ',
    );
    await waitFor(() =>
      expect(params()).toMatchObject({ searchTerm: 'allowance' }),
    );
    expect(screen.getByText('1 request match')).toBeOnTheScreen();
  });

  it('finds a request by its number rather than searching for it', async () => {
    byNumber.mockReturnValue({
      data: {
        data: ticket({ id: 't9', ticketNumber: 1051, title: 'Charger' }),
      },
      isError: false,
    } as never);
    await render(<RequestList />);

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
    await render(<RequestList />);

    await fireEvent.changeText(screen.getByTestId('search-requests'), '99999');
    expect(screen.getByText('No ticket #99999')).toBeOnTheScreen();
  });

  it('filters by status in a sheet, and back to all', async () => {
    await render(<RequestList />);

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
    expect(params()).toMatchObject({ status: 'RESOLVED' });
    expect(screen.getByTestId('status-filter')).toHaveProp(
      'accessibilityLabel',
      'Status: Resolved',
    );

    await fireEvent.press(screen.getByTestId('status-filter'));
    await fireEvent.press(
      within(screen.getByLabelText('Status')).getByText('All'),
    );
    expect(params()).toMatchObject({ status: undefined });
  });

  it('sorts by design 02’s columns, in a sheet', async () => {
    await render(<RequestList />);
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
    expect(params()).toMatchObject({ sortBy: 'createdAt', sortOrder: 'DESC' });
    expect(screen.getByTestId('sort')).toHaveProp(
      'accessibilityLabel',
      'Sort: Created',
    );
  });

  it('starts from the first page when the status or the sort changes', async () => {
    answer([ticket()], 45);
    await render(<RequestList />);

    await fireEvent(screen.getByTestId('request-list'), 'endReached');
    expect(params()).toMatchObject({ limit: 40 });

    await fireEvent.press(screen.getByTestId('status-filter'));
    await fireEvent.press(
      within(screen.getByLabelText('Status')).getByText('Open'),
    );
    expect(params()).toMatchObject({ limit: 20 });

    await fireEvent(screen.getByTestId('request-list'), 'endReached');
    await fireEvent.press(screen.getByTestId('sort'));
    await fireEvent.press(
      within(screen.getByLabelText('Sort')).getByText('Priority'),
    );
    expect(params()).toMatchObject({ limit: 20 });
  });

  it('says when nothing matches, and clears the search and the filters', async () => {
    answer([]);
    await render(<RequestList />);
    await fireEvent.press(screen.getByTestId('status-filter'));
    await fireEvent.press(
      within(screen.getByLabelText('Status')).getByText('Closed'),
    );
    await fireEvent.changeText(screen.getByTestId('search-requests'), 'zzz');

    expect(screen.getByText('No requests match')).toBeOnTheScreen();
    expect(
      screen.getByText('Try another search, or clear the filters.'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Clear filters'));
    expect(params()).not.toHaveProperty('status');
    expect(params()).not.toHaveProperty('searchTerm');
    expect(screen.getByTestId('search-requests')).toHaveProp('value', '');
  });

  it('with no requests, offers a question, and a ticket when allowed', async () => {
    answer([]);
    mockPermissions = ['ticket.create'];
    await render(<RequestList />);

    expect(screen.getByText('No requests yet')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Open a ticket'));
    expect(router.push).toHaveBeenCalledWith('/new-ticket');
  });

  it('says it couldn’t load, and tries again', async () => {
    answer(null);
    await render(<RequestList />);

    expect(screen.getByText('Couldn’t load your requests')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Try again'));
    expect(refetch).toHaveBeenCalled();
  });
});
