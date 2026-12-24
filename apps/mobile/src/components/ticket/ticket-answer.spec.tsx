import {
  setDefaultFetcher,
  type MessageResponseDto,
  type TicketResponseDto,
  type TicketStatusChangeResponseDto,
} from '@synapsedesk/api-client';
import {
  ANSWER_REFETCH_MS,
  OPENING_ANSWER_MS,
} from '@synapsedesk/client-logic';
import { INTERRUPTED_ANSWER_MS, REALTIME_EVENTS } from '@synapsedesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { TicketView } from './ticket-view';

const mockNavigation = { getState: () => ({ type: 'stack' }) };
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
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
// Importing it sets the app's own fetcher; the server here is below.
jest.mock('@/lib/session', () => ({ deviceName: () => 'Test phone' }));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'uuid-1' }));
const NO_SOCKET = { socket: null as object | null, ready: false, lost: true };
/** The connection as the app sees it; {@link connection} changes it. */
let mockRealtime = NO_SOCKET;
let mockChanged = () => undefined as void;
const mockHandlers = new Map<string, (frame: unknown) => void>();
jest.mock('@/lib/realtime', () => ({
  useRealtime: () =>
    jest.requireActual<typeof import('react')>('react').useSyncExternalStore(
      (changed) => {
        const before = mockChanged;
        mockChanged = () => {
          before();
          changed();
        };
        return () => undefined;
      },
      () => mockRealtime,
    ),
  useRealtimeEvent: (event: string, handler: (frame: unknown) => void) => {
    mockHandlers.set(event, handler);
  },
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

const PRIYA = { id: 'priya', fullName: 'Priya Shah' };

const messageOf = (over: Partial<MessageResponseDto>) =>
  ({
    isAiGenerated: false,
    isInternalNote: false,
    attachments: [],
    citations: [],
    clientMessageId: null,
    createdAt: new Date().toISOString(),
    ...over,
  }) as MessageResponseDto;

/** What the server holds. */
let ticket: TicketResponseDto;
let messages: MessageResponseDto[];
let history: TicketStatusChangeResponseDto[];
/** How many times the thread was read. */
let reads: number;
/** The phone has no network: every request fails. */
let offline: boolean;

setDefaultFetcher(async <T,>(url: string, init: RequestInit): Promise<T> => {
  await Promise.resolve();
  if (offline) throw new TypeError('Network request failed');
  const path = url.split('?')[0];
  if (path === '/api/v1/tickets/t1/messages') {
    if (init.method === 'POST') {
      const asked = messageOf({
        id: 'asked',
        senderId: PRIYA.id,
        sender: PRIYA as MessageResponseDto['sender'],
        content: 'Where is my refund?',
      });
      messages = [asked];
      return { data: { message: asked, skippedAttachments: [] } } as T;
    }
    reads += 1;
    return { data: { items: [...messages].reverse() } } as T;
  }
  if (path === '/api/v1/tickets/t1/history') return { data: [...history] } as T;
  if (path === '/api/v1/tickets/t1') return { data: { ...ticket } } as T;
  return { data: null } as T;
});

const wait = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

/** The ticket open with no socket. */
async function open() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <TicketView ticketId="t1" />
    </QueryClientProvider>,
  );
  // The ticket, then its thread: a wait draws only as it ends.
  await wait(10);
  await wait(10);
  reads = 0;
  return { queryClient, view };
}

/** The ticket open with no socket, and a question to the assistant posted. */
async function ask() {
  const opened = await open();
  await fireEvent.changeText(
    screen.getByTestId('reply'),
    'Where is my refund?',
  );
  await fireEvent.press(screen.getByTestId('send'));
  await wait(10);
  expect(screen.getByText('Where is my refund?')).toBeOnTheScreen();
  reads = 0;
  return opened;
}

/** The assistant's answer, stored. */
const answer = () =>
  messages.push(
    messageOf({
      id: 'ai1',
      isAiGenerated: true,
      senderId: null,
      content: 'It was sent on Oct 9.',
      answerStatus: 'DOC_ANSWER',
    }),
  );

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-10-10T09:30:00Z') });
  mockRealtime = NO_SOCKET;
  mockChanged = () => undefined;
  mockHandlers.clear();
  messages = [];
  history = [];
  reads = 0;
  offline = false;
  ticket = {
    id: 't1',
    ticketNumber: 1051,
    title: 'Refund',
    description: 'About my refund.',
    status: 'OPEN',
    priority: 'MEDIUM',
    source: 'WEB',
    authorId: PRIYA.id,
    author: PRIYA,
    currentAssigneeId: null,
    assignee: null,
    deletedAt: null,
    attachments: [],
    createdAt: '2026-10-10T09:00:00Z',
  } as unknown as TicketResponseDto;
});
afterEach(() => jest.useRealTimers());

describe('TicketView, a question asked without a socket', () => {
  it('shows the answer once it is stored, and stops looking', async () => {
    await ask();
    await wait(ANSWER_REFETCH_MS);
    expect(reads).toBe(1);
    expect(screen.queryByText('It was sent on Oct 9.')).toBeNull();

    answer();
    await wait(ANSWER_REFETCH_MS);
    expect(screen.getByText('It was sent on Oct 9.')).toBeOnTheScreen();
    expect(reads).toBe(2);
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(2);
  });

  it('stops looking once a person has the ticket', async () => {
    await ask();
    ticket.status = 'ESCALATED';
    await wait(ANSWER_REFETCH_MS);
    expect(reads).toBe(1);
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(1);
  });

  it('stops looking when no answer came in its wait', async () => {
    await ask();
    await wait(OPENING_ANSWER_MS - ANSWER_REFETCH_MS);
    const before = reads;
    expect(before).toBeGreaterThan(OPENING_ANSWER_MS / ANSWER_REFETCH_MS - 3);
    await wait(ANSWER_REFETCH_MS * 2);
    const after = reads;
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(after);
  });

  it('looks once more when the app comes back after the wait was over', async () => {
    await ask();
    // In the background no timer runs, so the wait passes unseen.
    answer();
    jest.setSystemTime(Date.now() + OPENING_ANSWER_MS * 2);
    await wait(ANSWER_REFETCH_MS);
    expect(screen.getByText('It was sent on Oct 9.')).toBeOnTheScreen();
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(1);
  });

  it('leaves no timer behind when the screen closes', async () => {
    const { queryClient, view } = await ask();
    await view.unmount();
    // Reading again an unseen thread sends nothing, so the ask itself is held.
    const again = jest.spyOn(queryClient, 'invalidateQueries');
    await wait(ANSWER_REFETCH_MS * 3);
    expect(again).not.toHaveBeenCalled();
  });
});

describe('TicketView, opened from Ask without a socket', () => {
  /** Opened a moment ago, its first answer on the way. */
  beforeEach(() => {
    ticket.source = 'CHAT';
    ticket.createdAt = new Date().toISOString();
  });

  it('shows the first answer once it is stored, and stops looking', async () => {
    await open();
    expect(screen.getByText('Writing an answer…')).toBeOnTheScreen();
    await wait(ANSWER_REFETCH_MS);
    expect(reads).toBe(1);

    answer();
    await wait(ANSWER_REFETCH_MS);
    expect(screen.getByText('It was sent on Oct 9.')).toBeOnTheScreen();
    expect(screen.queryByText('Writing an answer…')).toBeNull();
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(2);
  });

  it('stops looking once a person has the ticket', async () => {
    await open();
    ticket.status = 'ESCALATED';
    await wait(ANSWER_REFETCH_MS);
    expect(reads).toBe(1);
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(1);
  });

  it('stops looking when no answer came in its wait, and says so', async () => {
    await open();
    await wait(OPENING_ANSWER_MS + ANSWER_REFETCH_MS);
    expect(
      screen.getByText(/The assistant couldn’t be reached/),
    ).toBeOnTheScreen();
    const after = reads;
    expect(after).toBeGreaterThan(OPENING_ANSWER_MS / ANSWER_REFETCH_MS - 1);
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(after);
  });

  it('looks for nothing on a ticket whose wait was over when it was opened', async () => {
    ticket.createdAt = '2026-10-10T08:00:00Z';
    await open();
    await wait(ANSWER_REFETCH_MS * 3);
    expect(reads).toBe(0);
  });
});

describe('TicketView, a connection dropped while an answer is written', () => {
  const COMING = 'The full answer will show here when it’s ready.';
  const HANDED_OVER =
    'The assistant couldn’t answer this just now. A person from the support team will reply here.';

  /** Whether the send is acknowledged; if not, the connection drops first. */
  let acknowledged: boolean;
  /** Fails the send, as its connection dropping does. */
  let unacknowledged: () => void;
  /** How far the server's clock is ahead of the phone's, in ms. */
  let ahead: number;
  beforeEach(() => {
    acknowledged = true;
    ahead = 0;
  });
  /** Keeps the question, as the server does, and says its answer streams. */
  const socket = {
    emit: jest.fn(),
    timeout: () => ({
      emitWithAck: (_event: string, sent: { clientMessageId: string }) => {
        messages.push(
          messageOf({
            id: 'asked',
            createdAt: new Date(Date.now() + ahead).toISOString(),
            clientMessageId: sent.clientMessageId,
            senderId: PRIYA.id,
            sender: PRIYA as MessageResponseDto['sender'],
            content: 'Where is my refund?',
          }),
        );
        if (!acknowledged)
          return new Promise((_resolve, reject) => {
            unacknowledged = () => reject(new Error('disconnected'));
          });
        return Promise.resolve({
          success: true,
          data: { messageId: 'asked', streamId: 's1', skippedAttachments: [] },
        });
      },
    }),
  };
  const connection = (next: typeof mockRealtime) =>
    act(() => {
      mockRealtime = next;
      mockChanged();
    });
  const server = (event: string, data: object) =>
    act(() => mockHandlers.get(event)?.({ success: true, data }));

  /** An earlier question had no answer, so "Ask a person" has a place to be. */
  async function dropped() {
    mockRealtime = { socket, ready: true, lost: false };
    messages = [
      messageOf({
        id: 'miss',
        isAiGenerated: true,
        senderId: null,
        content: 'The documents don’t say.',
        answerStatus: 'DOC_MISSING',
        createdAt: '2026-10-10T09:10:00Z',
      }),
    ];
    await ask();
    await server(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 's1',
      ticketId: 't1',
      askedMessageId: 'asked',
      token: 'It was sent',
    });
    expect(screen.getByText('Writing an answer…')).toBeOnTheScreen();
    jest.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
    await connection({ socket, ready: false, lost: true });
  }

  /** Past the next look, and what it brought drawn: a wait draws as it ends. */
  async function looked() {
    await wait(ANSWER_REFETCH_MS);
    await wait(10);
  }

  function expectGivenUp() {
    expect(screen.queryByText(COMING)).toBeNull();
    expect(
      screen.getByText(
        'The answer stopped before it finished. Ask again, or ask a person to take over.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getAllByText('Ask a person')).toHaveLength(1);
  }

  it('says the answer is coming, and offers nothing else', async () => {
    await dropped();
    expect(screen.getByText(COMING)).toBeOnTheScreen();
    expect(screen.getByText('It was sent')).toBeOnTheScreen();
    expect(screen.queryByText('Writing an answer…')).toBeNull();
    expect(screen.queryByText('Stop')).toBeNull();
    expect(screen.queryByText('Ask a person')).toBeNull();
  });

  /** What a screen reader was told since the drop, in order. */
  const heard = () =>
    jest
      .mocked(AccessibilityInfo.announceForAccessibility)
      .mock.calls.map(([text]) => text);

  it('is heard once, and is no longer busy', async () => {
    await dropped();
    await looked();
    const thread = screen.getByLabelText('Conversation');
    expect(within(thread).getAllByText(COMING)).toHaveLength(1);
    for (const frame of within(thread).getAllByLabelText('SynapseDesk AI'))
      expect(frame).not.toBeBusy();
    expect(heard()).toEqual([COMING]);
  });

  it('shows the stored answer in its place, still without a connection', async () => {
    await dropped();
    answer();
    await looked();
    expect(screen.getAllByText('It was sent on Oct 9.')).toHaveLength(1);
    expect(screen.queryByText('It was sent')).toBeNull();
    expect(screen.queryByText(COMING)).toBeNull();
    expect(screen.getAllByText('Where is my refund?')).toHaveLength(1);
    expect(heard()).toEqual([COMING, 'The assistant answered.']);
    const read = reads;
    await wait(INTERRUPTED_ANSWER_MS);
    expect(heard()).toHaveLength(2);
    expect(reads).toBe(read);
    expect(screen.queryByText(/stopped before it finished/)).toBeNull();
  });

  it('shows the stored answer as soon as it is connected again', async () => {
    await dropped();
    answer();
    await connection({ socket, ready: true, lost: false });
    expect(screen.getByText(COMING)).toBeOnTheScreen();
    await server(REALTIME_EVENTS.ticketJoined, { ticketId: 't1' });
    await wait(10);
    expect(screen.getAllByText('It was sent on Oct 9.')).toHaveLength(1);
    expect(screen.queryByText(COMING)).toBeNull();
  });

  it('comes after its question though the phone’s clock is behind', async () => {
    ahead = 30_000;
    await dropped();
    await looked();
    expect(
      screen
        .getAllByText(/^(Where is my refund\?|It was sent)$/)
        .map((node) => String(node.props.children)),
    ).toEqual(['Where is my refund?', 'It was sent']);
  });

  it('gives way to the notice that a person has it', async () => {
    await dropped();
    messages.push(
      messageOf({
        id: 'handed',
        isAiGenerated: true,
        senderId: null,
        content: HANDED_OVER,
      }),
    );
    history = [
      {
        id: 'h1',
        toStatus: 'ESCALATED',
        changedAt: new Date().toISOString(),
        noticeId: 'handed',
      } as TicketStatusChangeResponseDto,
    ];
    ticket.status = 'ESCALATED';
    await looked();
    // It isn't an answer: only the earlier one can be rated. And it says the
    // escalation itself.
    expect(screen.getAllByText('Helpful?')).toHaveLength(1);
    expect(screen.queryByText(/^Escalated to the support team/)).toBeNull();
    expect(screen.getAllByText(HANDED_OVER)).toHaveLength(1);
    // Nobody answered: what it says instead is heard.
    expect(heard()).toEqual([COMING, HANDED_OVER]);
    expect(screen.queryByText(COMING)).toBeNull();
    expect(screen.queryByText('It was sent')).toBeNull();
    expect(screen.queryByText('Ask a person')).toBeNull();
  });

  it('offers a person once its wait is over, and still takes a late answer', async () => {
    await dropped();
    await wait(INTERRUPTED_ANSWER_MS - 1);
    expect(screen.getByText(COMING)).toBeOnTheScreen();
    expect(screen.queryByText('Ask a person')).toBeNull();
    await looked();
    expectGivenUp();
    const GIVEN_UP =
      'The answer stopped before it finished. Ask again, or ask a person to take over.';
    expect(heard()).toEqual([COMING, GIVEN_UP]);

    answer();
    await server(REALTIME_EVENTS.ticketJoined, { ticketId: 't1' });
    await wait(10);
    expect(screen.getAllByText('It was sent on Oct 9.')).toHaveLength(1);
    expect(screen.queryByText(/stopped before it finished/)).toBeNull();
    expect(heard()).toEqual([COMING, GIVEN_UP, 'The assistant answered.']);
  });

  it('is heard to have stopped once, though its words change when a person has it', async () => {
    await dropped();
    await wait(INTERRUPTED_ANSWER_MS);
    await looked();
    expect(heard()).toHaveLength(2);
    ticket.status = 'ESCALATED';
    await server(REALTIME_EVENTS.ticketJoined, { ticketId: 't1' });
    await wait(10);
    expect(
      screen.getByText(
        'The answer stopped before it finished. The support team will reply here.',
      ),
    ).toBeOnTheScreen();
    expect(heard()).toHaveLength(2);
  });

  it('shows the stored answer in its place when the drop came before the acknowledgment', async () => {
    acknowledged = false;
    await dropped();
    await act(() => unacknowledged());
    expect(screen.getByText('Not sent.')).toBeOnTheScreen();
    answer();
    await looked();
    // The question it stored gives way too, though it was never acknowledged.
    expect(screen.getAllByText('Where is my refund?')).toHaveLength(1);
    expect(screen.queryByText('Not sent.')).toBeNull();
    expect(screen.getAllByText('It was sent on Oct 9.')).toHaveLength(1);
    expect(screen.queryByText('It was sent')).toBeNull();
    expect(screen.queryByText(COMING)).toBeNull();
  });

  describe('offline for longer than the wait', () => {
    beforeEach(async () => {
      await dropped();
      offline = true;
      await wait(INTERRUPTED_ANSWER_MS * 2);
      await wait(10);
      expect(screen.getByText(COMING)).toBeOnTheScreen();
      expect(screen.queryByText('Ask a person')).toBeNull();
    });

    it('still waits, and shows the answer stored meanwhile', async () => {
      answer();
      offline = false;
      await looked();
      expect(screen.getAllByText('It was sent on Oct 9.')).toHaveLength(1);
      expect(screen.queryByText('It was sent')).toBeNull();
      expect(screen.queryByText(COMING)).toBeNull();
      expect(screen.queryByText(/stopped before it finished/)).toBeNull();
    });

    it('offers a person only after a read that is without it', async () => {
      offline = false;
      await looked();
      expectGivenUp();
    });
  });
});
