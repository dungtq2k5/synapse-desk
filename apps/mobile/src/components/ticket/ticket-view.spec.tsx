import {
  ApiError,
  attachmentsControllerRemoveV1,
  ticketsControllerEscalateV1,
  useMessagesControllerListV1,
  useTicketsControllerGetV1,
  useTicketsControllerListStatusChangesV1,
  type MessageResponseDto,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Dimensions, ScrollView } from 'react-native';
import { leaveOpeningSkipped } from '@/lib/attachments';
import { router } from 'expo-router';
import { TicketView } from './ticket-view';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  ticketsControllerEscalateV1: jest.fn(),
  attachmentsControllerRemoveV1: jest.fn(),
  useMessagesControllerListV1: jest.fn(),
  useTicketsControllerGetV1: jest.fn(),
  useTicketsControllerListStatusChangesV1: jest.fn(),
  useMessageFeedbackControllerOwnV1: jest.fn(() => ({ data: undefined })),
}));
const mockNavigation = { getState: () => ({ type: 'stack' }) };
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  // On screen until it unmounts.
  useFocusEffect: (effect: () => () => void) =>
    jest
      .requireActual<typeof import('react')>('react')
      .useEffect(effect, [effect]),
  router: { push: jest.fn(), navigate: jest.fn() },
  usePathname: () => '/tickets/t1',
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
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
/** What the live hook holds beyond the stored thread; a test sets it. */
let mockLive: Record<string, unknown> = {};
jest.mock('./use-live-ticket', () => ({
  useLiveTicket: () => ({
    pending: [],
    answers: [],
    notices: [],
    typingUserIds: [],
    skipped: {},
    ...mockLive,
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

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);

beforeEach(() => {
  jest.clearAllMocks();
  mockLive = {};
});

describe('TicketView', () => {
  it('offers the requester a person after an answer the documents didn’t have', async () => {
    jest.mocked(ticketsControllerEscalateV1).mockResolvedValue({} as never);
    given(ticket());
    await render(<TicketView ticketId="t1" />, { wrapper });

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

  it('says the assistant couldn’t be reached when no first answer ever started, with a person on offer', async () => {
    // Long past the wait, and nothing in the thread.
    given(ticket(), []);
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(
      await screen.findByText(
        'The assistant couldn’t be reached for this question. Ask a person to take over.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/stopped before it finished/)).toBeNull();
    expect(screen.getByText('Ask a person')).toBeOnTheScreen();
  });

  it('offers no person once the support team has it', async () => {
    given(ticket({ status: 'ESCALATED' }));
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(
      screen.getByText(
        'The support team has your question and will reply here.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText('Ask a person')).toBeNull();
  });

  it('says a closed ticket is closed, with no reply box', async () => {
    given(ticket({ status: 'CLOSED' }));
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(screen.getByText('This ticket is closed.')).toBeOnTheScreen();
    expect(screen.queryByTestId('reply')).toBeNull();
  });

  it('gives one answer for a ticket that’s gone or not the viewer’s', async () => {
    given(new ApiError(404, null));
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(screen.getByText('We can’t find that ticket')).toBeOnTheScreen();
  });

  it('says a thread that didn’t load as an alert, with Try again', async () => {
    jest.mocked(useTicketsControllerGetV1).mockReturnValue({
      isError: true,
      error: new TypeError('Network request failed'),
      refetch: mockTicketRefetch,
    } as never);
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(screen.getByText('Couldn’t load this request')).toBeOnTheScreen();
    expect(
      screen.getByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Try again'));
    expect(mockTicketRefetch).toHaveBeenCalled();
  });
  it('shows a requester the ticket’s details in a sheet', async () => {
    given(
      ticket({
        status: 'ESCALATED',
        currentAssigneeId: 'maya',
        assignee: { id: 'maya', fullName: 'Maya Chen' },
        currentDepartmentId: 'd1',
        department: { id: 'd1', name: 'People Operations' },
        createdAt: '2026-12-08T09:12:00Z',
        updatedAt: '2026-12-08T09:30:00Z',
        escalatedAt: '2026-12-08T09:15:00Z',
        resolvedAt: null,
      } as Partial<TicketResponseDto>),
    );
    await render(<TicketView ticketId="t1" />, { wrapper });

    await fireEvent.press(screen.getByTestId('ticket-details'));
    const sheet = screen.getByLabelText('Ticket #1051');
    for (const text of [
      'Assignee',
      'Maya Chen',
      'People Operations',
      'Resolved',
      '—',
    ]) {
      expect(within(sheet).getByText(text)).toBeOnTheScreen();
    }
    // The status, and the row for when it was escalated.
    expect(within(sheet).getAllByText('Escalated')).toHaveLength(2);
    await fireEvent.press(within(sheet).getByLabelText('Close'));
    expect(screen.queryByLabelText('Ticket #1051')).toBeNull();
  });

  it('says a ticket is unassigned, in no department, in its details', async () => {
    given(ticket({ currentDepartmentId: null }));
    await render(<TicketView ticketId="t1" />, { wrapper });

    await fireEvent.press(screen.getByTestId('ticket-details'));
    const sheet = screen.getByLabelText('Ticket #1051');
    expect(within(sheet).getByText('Unassigned')).toBeOnTheScreen();
    expect(within(sheet).getByLabelText('Department: —')).toBeOnTheScreen();
  });

  it('asks Helpful? under an AI answer, but not one that was removed', async () => {
    given(ticket(), [
      aiMessage,
      { ...aiMessage, id: 'ai2', redactedAt: '2026-10-10T09:40:00Z' },
    ]);
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(screen.getAllByText('Helpful?')).toHaveLength(1);
  });

  it('offers Edit on the person’s own message while its window is open', async () => {
    const mine = (id: string, editableUntil: string | null) =>
      ({
        id,
        content: `Message ${id}`,
        isAiGenerated: false,
        isInternalNote: false,
        senderId: 'priya',
        sender: { id: 'priya', fullName: 'Priya Shah' },
        attachments: [],
        redactedAt: null,
        editedAt: null,
        editableUntil,
        createdAt: '2026-10-10T09:32:00Z',
      }) as unknown as MessageResponseDto;
    const later = new Date(Date.now() + 10 * 60_000).toISOString();
    const earlier = new Date(Date.now() - 60_000).toISOString();
    given(ticket(), [mine('m1', later), mine('m2', earlier), mine('m3', null)]);
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(screen.getAllByTestId('edit-message')).toHaveLength(1);
    await fireEvent.press(screen.getByTestId('edit-message'));
    expect(screen.getByTestId('edit-box')).toHaveProp('value', 'Message m1');
    expect(screen.queryByTestId('edit-message')).toBeNull();
  });

  it('counts new entries in a pill while the reader is scrolled up', async () => {
    given(ticket(), [aiMessage]);
    const view = await render(<TicketView ticketId="t1" />, { wrapper });
    const scrolled = (y: number) =>
      fireEvent.scroll(screen.getByTestId('thread'), {
        nativeEvent: {
          contentOffset: { y },
          contentSize: { height: 2000 },
          layoutMeasurement: { height: 800 },
        },
      });

    await scrolled(1200);
    await scrolled(100);
    given(ticket(), [aiMessage, { ...aiMessage, id: 'ai2' }]);
    await view.rerender(<TicketView ticketId="t1" />);
    expect(screen.getByText('1 new message')).toBeOnTheScreen();

    await act(() => fireEvent.press(screen.getByTestId('new-messages')));
    expect(screen.queryByTestId('new-messages')).toBeNull();
  });

  describe('the end of the thread', () => {
    const thread = () => screen.getByTestId('thread');
    const scrolled = (y: number, height = 2000) =>
      fireEvent.scroll(thread(), {
        nativeEvent: {
          contentOffset: { y },
          contentSize: { height },
          layoutMeasurement: { height: 800 },
        },
      });

    it('holds the reply box where it is while the reader is there, and nothing further up', async () => {
      given(ticket(), [aiMessage]);
      await render(<TicketView ticketId="t1" />, { wrapper });
      const { minIndexForVisible } = thread().props
        .maintainVisibleContentPosition as { minIndexForVisible: number };
      // The index counts the scrolled content's own views.
      const [content] = thread()
        .children as (typeof thread extends () => infer T ? T : never)[];
      expect(content.children[minIndexForVisible]).toBe(
        screen.getByTestId('reply-area'),
      );
      expect(
        within(screen.getByTestId('reply-area')).getByTestId('reply'),
      ).toBeOnTheScreen();

      await scrolled(1200);
      await scrolled(100);
      expect(thread().props.maintainVisibleContentPosition).toBeUndefined();
      // Partway back down is still not there.
      await scrolled(600);
      expect(thread().props.maintainVisibleContentPosition).toBeUndefined();
      await scrolled(1200);
      expect(thread().props.maintainVisibleContentPosition).toBeDefined();
    });

    it('isn’t left when the thread grows past it, before the scroll catches up', async () => {
      given(ticket(), [aiMessage]);
      const view = await render(<TicketView ticketId="t1" />, { wrapper });
      const toEnd = jest.spyOn(ScrollView.prototype, 'scrollToEnd');
      await scrolled(1200);
      await scrolled(1200, 2200);
      await scrolled(1300, 2200);
      await fireEvent(thread(), 'contentSizeChange', 400, 2200);
      expect(toEnd).toHaveBeenCalledWith({ animated: true });

      given(ticket(), [aiMessage, { ...aiMessage, id: 'ai2' }]);
      await view.rerender(<TicketView ticketId="t1" />);
      expect(screen.queryByTestId('new-messages')).toBeNull();
    });

    it('is gone back to when the thread gets shorter, which moves it too far up', async () => {
      given(ticket(), [aiMessage]);
      await render(<TicketView ticketId="t1" />, { wrapper });
      const toEnd = jest.spyOn(ScrollView.prototype, 'scrollToEnd');
      await scrolled(1200);
      toEnd.mockClear();
      await scrolled(1080, 1940);
      expect(toEnd).toHaveBeenCalledWith({ animated: false });
      expect(thread().props.maintainVisibleContentPosition).toBeDefined();

      // A reader further up stays where they are.
      await scrolled(1140, 1940);
      await scrolled(100, 1940);
      toEnd.mockClear();
      await scrolled(40, 1880);
      expect(toEnd).not.toHaveBeenCalled();
      expect(thread().props.maintainVisibleContentPosition).toBeUndefined();
    });

    it('stays there when the view gets smaller, as a banner makes it, but moves no reader further up', async () => {
      given(ticket(), [aiMessage]);
      await render(<TicketView ticketId="t1" />, { wrapper });
      const toEnd = jest.spyOn(ScrollView.prototype, 'scrollToEnd');
      const smaller = () =>
        fireEvent(thread(), 'layout', {
          nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 700 } },
        });
      await smaller();
      expect(toEnd).toHaveBeenCalledWith({ animated: false });

      toEnd.mockClear();
      await scrolled(1200);
      await scrolled(100);
      await smaller();
      expect(toEnd).not.toHaveBeenCalled();
    });
  });

  it('shows no pill for entries that arrive at the bottom, and clears it there', async () => {
    given(ticket(), [aiMessage]);
    const view = await render(<TicketView ticketId="t1" />, { wrapper });
    given(ticket(), [aiMessage, { ...aiMessage, id: 'ai2' }]);
    await view.rerender(<TicketView ticketId="t1" />);
    expect(screen.queryByTestId('new-messages')).toBeNull();

    for (const y of [1200, 0])
      await fireEvent.scroll(screen.getByTestId('thread'), {
        nativeEvent: {
          contentOffset: { y },
          contentSize: { height: 2000 },
          layoutMeasurement: { height: 800 },
        },
      });
    given(ticket(), [
      aiMessage,
      { ...aiMessage, id: 'ai2' },
      { ...aiMessage, id: 'ai3' },
    ]);
    await view.rerender(<TicketView ticketId="t1" />);
    expect(screen.getByText('1 new message')).toBeOnTheScreen();
    await fireEvent.scroll(screen.getByTestId('thread'), {
      nativeEvent: {
        contentOffset: { y: 1200 },
        contentSize: { height: 2000 },
        layoutMeasurement: { height: 800 },
      },
    });
    expect(screen.queryByTestId('new-messages')).toBeNull();
  });

  const file = (id: string, fileName: string, messageId: string | null) => ({
    id,
    fileName,
    messageId,
    fileSizeBytes: 2048,
  });

  it('deletes a file of the opening while its author’s window is open, and names what the create skipped', async () => {
    jest.mocked(attachmentsControllerRemoveV1).mockResolvedValue(undefined);
    leaveOpeningSkipped('t1', ['invoice.heic']);
    given(
      ticket({
        attachments: [file('f1', 'receipt.pdf', null)] as never,
        openingFilesDeletableUntil: new Date(
          Date.now() + 10 * 60_000,
        ).toISOString(),
      }),
    );
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(
      screen.getByText(
        'We couldn’t attach invoice.heic, so the answer doesn’t use it. You can attach it again below.',
      ),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByLabelText('Delete receipt.pdf'));
    const sheet = screen.getByLabelText('Delete receipt.pdf?');
    expect(
      within(sheet).getByText(
        'It’s removed from this ticket for everyone. This can’t be undone.',
      ),
    ).toBeOnTheScreen();
    await act(() => fireEvent.press(screen.getByTestId('delete-file')));
    expect(attachmentsControllerRemoveV1).toHaveBeenCalledWith('f1');
    expect(screen.queryByLabelText('Delete receipt.pdf?')).toBeNull();
  });

  it('keeps a long file name inside the bubble: one line, shortened in the middle, the size and Delete beside it', async () => {
    const long = `Scan_${'x'.repeat(240)}_final.pdf`;
    given(
      ticket({
        attachments: [file('f1', long, null)] as never,
        openingFilesDeletableUntil: new Date(
          Date.now() + 10 * 60_000,
        ).toISOString(),
      }),
    );
    await render(<TicketView ticketId="t1" />, { wrapper });

    const name = screen.getByText(long);
    expect(name).toHaveProp('numberOfLines', 1);
    expect(name).toHaveProp('ellipsizeMode', 'middle');
    expect(name.props.className).toContain('shrink');
    // Room for Android's ellipsis, which draws past its box, growing with the
    // font (Jest's window has fontScale 2).
    const { fontScale } = Dimensions.get('window');
    expect(fontScale).not.toBe(1);
    expect(name).toHaveStyle({ marginRight: 6 * fontScale });
    expect(name.props.className).toContain('overflow-visible');
    // The chip and the row holding it and Delete give way to the bubble.
    const classes: string[] = [];
    for (let at = name.parent; at; at = at.parent) {
      if (typeof at.props.className === 'string') {
        classes.push(at.props.className);
      }
    }
    expect(classes).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/\bmin-w-0 shrink flex-row\b/),
        expect.stringMatching(/\bmax-w-full shrink flex-row\b/),
      ]),
    );
    expect(screen.getByText('2 KB')).toBeOnTheScreen();
    expect(screen.getByLabelText(`Delete ${long}`)).toBeOnTheScreen();
  });

  it('offers no Delete once the window closed, or on a message no longer editable', async () => {
    const message = (editableUntil: string | null) =>
      ({
        id: 'm1',
        content: 'Here it is',
        isAiGenerated: false,
        isInternalNote: false,
        senderId: 'priya',
        sender: { id: 'priya', fullName: 'Priya Shah' },
        attachments: [file('f2', 'photo.jpg', 'm1')],
        redactedAt: null,
        editedAt: null,
        editableUntil,
        createdAt: '2026-10-10T09:32:00Z',
      }) as unknown as MessageResponseDto;
    given(
      ticket({
        attachments: [file('f1', 'receipt.pdf', null)] as never,
        openingFilesDeletableUntil: null,
      }),
      [message(null)],
    );
    const { rerender } = await render(<TicketView ticketId="t1" />, {
      wrapper,
    });
    expect(screen.queryByLabelText('Delete receipt.pdf')).toBeNull();
    expect(screen.queryByLabelText('Delete photo.jpg')).toBeNull();

    given(ticket(), [
      message(new Date(Date.now() + 10 * 60_000).toISOString()),
    ]);
    await rerender(<TicketView ticketId="t1" />);
    await fireEvent.press(screen.getByLabelText('Delete photo.jpg'));
    expect(
      screen.getByText(
        'It’s removed from this message for everyone. This can’t be undone.',
      ),
    ).toBeOnTheScreen();
  });

  it('names the files each entry went without', async () => {
    mockLive = {
      pending: [
        {
          clientMessageId: 'c1',
          content: 'Here it is',
          isInternalNote: false,
          createdAt: '2026-10-10T09:40:00Z',
          state: 'sending',
          messageId: 'm5',
        },
      ],
      answers: [
        {
          streamId: 's1',
          text: 'Reading it.',
          startedAt: '2026-10-10T09:41:00Z',
          state: 'streaming',
        },
      ],
      skipped: {
        ai1: { by: 'assistant', names: ['invoice.heic'] },
        m5: { by: 'send', names: ['a.pdf', 'b.pdf'] },
        s1: { by: 'assistant', names: ['scan.png'] },
      },
    };
    given(ticket());
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(
      screen.getByText(
        'The assistant couldn’t read invoice.heic; the support team can still see it.',
      ),
    ).toBeOnTheScreen();
    expect(
      screen.getByText(
        'We couldn’t attach a.pdf and b.pdf, so the answer doesn’t use them. You can attach them again below.',
      ),
    ).toBeOnTheScreen();
    expect(
      screen.getByText(
        'The assistant couldn’t read scan.png; the support team can still see it.',
      ),
    ).toBeOnTheScreen();
  });

  it('tells a requester what a notice means for them', async () => {
    mockLive = {
      notices: [
        { kind: 'ai-unavailable', at: '2026-10-10T09:40:00Z', id: 'n1' },
        { kind: 'escalated', at: '2026-10-10T09:41:00Z', id: 'n2' },
      ],
    };
    given(ticket());
    await render(<TicketView ticketId="t1" />, { wrapper });

    expect(
      screen.getByText('The assistant isn’t available right now.'),
    ).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Escalated to the support team. A person will reply here.',
      ),
    ).toBeOnTheScreen();
  });

  it('opens a source of an answer at its passage', async () => {
    given(ticket(), [
      {
        ...aiMessage,
        answerStatus: 'DOC_ANSWER',
        citations: [
          {
            chunkId: 'c4',
            documentId: 'd1',
            documentTitle: 'Remote Work Policy.pdf',
            pageNumber: 4,
          },
        ],
      } as unknown as MessageResponseDto,
    ]);
    await render(<TicketView ticketId="t1" />, { wrapper });

    await fireEvent.press(
      screen.getByLabelText('[1] Remote Work Policy.pdf, p. 4'),
    );
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/knowledge/[articleId]',
      params: { articleId: 'd1', passage: 'c4' },
    });
  });
});
