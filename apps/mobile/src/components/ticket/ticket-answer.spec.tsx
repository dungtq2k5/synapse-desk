import {
  setDefaultFetcher,
  type MessageResponseDto,
  type TicketResponseDto,
} from '@synapsedesk/api-client';
import {
  ANSWER_REFETCH_MS,
  OPENING_ANSWER_MS,
} from '@synapsedesk/client-logic';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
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
jest.mock('@/lib/realtime', () => ({
  useRealtime: () => ({ socket: null, ready: false, lost: true }),
  useRealtimeEvent: () => undefined,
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
    createdAt: new Date().toISOString(),
    ...over,
  }) as MessageResponseDto;

/** What the server holds. */
let ticket: TicketResponseDto;
let messages: MessageResponseDto[];
/** How many times the thread was read. */
let reads: number;

setDefaultFetcher(async <T,>(url: string, init: RequestInit): Promise<T> => {
  await Promise.resolve();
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
  messages = [];
  reads = 0;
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
