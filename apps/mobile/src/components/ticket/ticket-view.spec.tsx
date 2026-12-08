import {
  ApiError,
  ticketsControllerEscalateV1,
  useMessagesControllerListV1,
  useTicketsControllerGetV1,
  useTicketsControllerListStatusChangesV1,
  type MessageResponseDto,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { TicketView } from './ticket-view';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  ticketsControllerEscalateV1: jest.fn(),
  useMessagesControllerListV1: jest.fn(),
  useTicketsControllerGetV1: jest.fn(),
  useTicketsControllerListStatusChangesV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn() },
  usePathname: () => '/tickets/t1',
}));
jest.mock('@/lib/realtime', () => ({
  useRealtime: () => ({ socket: null, ready: false, lost: false }),
}));
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      warning: null,
      me: {
        user: { id: 'priya', fullName: 'Priya Shah', email: 'p@n.health' },
        organizationName: 'Northwind Health',
        permissionCodes: [],
      },
    },
  }),
}));
const mockRefetch = jest.fn();
const mockTicketRefetch = jest.fn();
jest.mock('./use-live-ticket', () => ({
  useLiveTicket: () => ({
    pending: [],
    answers: [],
    notices: [],
    typingUserIds: [],
    send: jest.fn(),
    retry: jest.fn(),
    stop: jest.fn(),
    signalTyping: jest.fn(),
    refetch: mockRefetch,
  }),
}));

const ticket = (over: Partial<TicketResponseDto> = {}) =>
  ({
    id: 't1',
    ticketNumber: 1051,
    title: 'Does the allowance reset in January?',
    description: 'Does the allowance reset in January?',
    status: 'OPEN',
    priority: 'MEDIUM',
    source: 'CHAT',
    authorId: 'priya',
    author: { id: 'priya', fullName: 'Priya Shah' },
    currentAssigneeId: null,
    assignee: null,
    deletedAt: null,
    attachments: [],
    createdAt: '2026-10-10T09:30:00Z',
    ...over,
  }) as TicketResponseDto;

const aiMessage = {
  id: 'ai1',
  content: 'The documents don’t say.',
  isAiGenerated: true,
  isInternalNote: false,
  senderId: null,
  answerStatus: 'DOC_MISSING',
  citations: [],
  attachments: [],
  createdAt: '2026-10-10T09:31:00Z',
} as unknown as MessageResponseDto;

function given(data: TicketResponseDto | Error, messages = [aiMessage]) {
  jest
    .mocked(useTicketsControllerGetV1)
    .mockReturnValue(
      (data instanceof Error
        ? { isError: true, error: data }
        : { data: { data } }) as never,
    );
  jest.mocked(useMessagesControllerListV1).mockReturnValue({
    data: { data: { items: messages } },
    isPending: false,
  } as never);
  jest.mocked(useTicketsControllerListStatusChangesV1).mockReturnValue({
    data: { data: [] },
  } as never);
}

beforeEach(() => jest.clearAllMocks());

describe('TicketView', () => {
  it('offers the requester a person after an answer the documents didn’t have', async () => {
    jest.mocked(ticketsControllerEscalateV1).mockResolvedValue({} as never);
    given(ticket());
    await render(<TicketView ticketId="t1" />);

    expect(
      screen.getByText(
        'Not what you needed? A person from the support team can take over.',
      ),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Ask a person'));
    await waitFor(() =>
      expect(ticketsControllerEscalateV1).toHaveBeenCalledWith('t1', {}),
    );
    expect(mockRefetch).toHaveBeenCalledWith({ ticket: true });
  });

  it('offers no person once the support team has it', async () => {
    given(ticket({ status: 'ESCALATED' }));
    await render(<TicketView ticketId="t1" />);

    expect(
      screen.getByText(
        'The support team has your question and will reply here.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText('Ask a person')).toBeNull();
  });

  it('says a closed ticket is closed, with no reply box', async () => {
    given(ticket({ status: 'CLOSED' }));
    await render(<TicketView ticketId="t1" />);

    expect(screen.getByText('This ticket is closed.')).toBeOnTheScreen();
    expect(screen.queryByTestId('reply')).toBeNull();
  });

  it('gives one answer for a ticket that’s gone or not the viewer’s', async () => {
    given(new ApiError(404, null));
    await render(<TicketView ticketId="t1" />);

    expect(screen.getByText('We can’t find that ticket')).toBeOnTheScreen();
  });

  it('says a thread that didn’t load as an alert, with Try again', async () => {
    jest.mocked(useTicketsControllerGetV1).mockReturnValue({
      isError: true,
      error: new TypeError('Network request failed'),
      refetch: mockTicketRefetch,
    } as never);
    await render(<TicketView ticketId="t1" />);

    expect(screen.getByText('Couldn’t load this request')).toBeOnTheScreen();
    expect(
      screen.getByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Try again'));
    expect(mockTicketRefetch).toHaveBeenCalled();
  });
});
