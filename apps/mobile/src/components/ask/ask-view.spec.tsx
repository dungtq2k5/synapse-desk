import {
  ApiError,
  chatControllerStartV1,
  useKnowledgeControllerListArticlesV1,
  useTicketsControllerListV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { router } from 'expo-router';
import { registerForPush } from '@/lib/push';
import { AskView } from './ask-view';

jest.mock('@/lib/push', () => ({
  registerForPush: jest.fn(() => Promise.resolve(true)),
}));

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  chatControllerStartV1: jest.fn(),
  useKnowledgeControllerListArticlesV1: jest.fn(),
  useTicketsControllerListV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn() },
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

const start = jest.mocked(chatControllerStartV1);

async function renderAsk() {
  await render(
    <QueryClientProvider client={new QueryClient()}>
      <AskView />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(useKnowledgeControllerListArticlesV1).mockReturnValue({
    data: { data: { meta: { totalItems: 4 }, items: [] } },
  } as never);
  jest.mocked(useTicketsControllerListV1).mockReturnValue({
    data: { data: { items: [], meta: { totalItems: 0 } } },
  } as never);
});

describe('AskView', () => {
  it('names the organization, and says what the question will be saved as', async () => {
    await renderAsk();
    expect(
      screen.getByText(/Answers come from Northwind Health’s documents/),
    ).toBeOnTheScreen();

    await fireEvent.changeText(
      screen.getByTestId('question'),
      'When does the allowance reset? I started in March.',
    );
    expect(
      screen.getByText(
        'It’ll be saved as “When does the allowance reset?” in My requests.',
      ),
    ).toBeOnTheScreen();
  });

  it('asks for a little more when the question is too short to title', async () => {
    await renderAsk();
    await fireEvent.changeText(screen.getByTestId('question'), 'Hi');
    await fireEvent.press(screen.getByTestId('ask'));

    expect(
      screen.getByText('Ask a little more so we can help.'),
    ).toBeOnTheScreen();
    expect(start).not.toHaveBeenCalled();
  });

  it('starts a conversation under the derived title, and opens it', async () => {
    start.mockResolvedValue({ data: { id: 't1' } } as never);
    await renderAsk();
    await fireEvent.changeText(
      screen.getByTestId('question'),
      ' When does it reset? I started in March. ',
    );
    await fireEvent.press(screen.getByTestId('ask'));

    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith('/tickets/t1'),
    );
    expect(start).toHaveBeenCalledWith({
      title: 'When does it reset?',
      message: 'When does it reset? I started in March.',
    });
    // A reply is what they wait for now: the moment to ask for notifications.
    expect(registerForPush).toHaveBeenCalledWith({ ask: true });
  });

  it('asks for notifications only once a question is sent', async () => {
    start.mockRejectedValue(new Error('down'));
    await renderAsk();
    await fireEvent.changeText(screen.getByTestId('question'), 'Where is it?');
    await fireEvent.press(screen.getByTestId('ask'));

    expect(
      await screen.findByText('Couldn’t send your question'),
    ).toBeOnTheScreen();
    expect(registerForPush).not.toHaveBeenCalled();
  });

  it('says when to try again after too many questions, keeping the question', async () => {
    start.mockRejectedValue(new ApiError(429, { error: 'Too many' }, 120));
    await renderAsk();
    await fireEvent.changeText(screen.getByTestId('question'), 'Where is it?');
    await fireEvent.press(screen.getByTestId('ask'));

    expect(await screen.findByText('Too many questions')).toBeOnTheScreen();
    expect(screen.getByText(/Try again in 2 minutes\./)).toBeOnTheScreen();
    expect(screen.getByTestId('question')).toHaveDisplayValue('Where is it?');
  });

  it('shows the first-time note before any request', async () => {
    await renderAsk();
    expect(
      screen.getByText('Your questions and requests will appear here'),
    ).toBeOnTheScreen();
  });
});
