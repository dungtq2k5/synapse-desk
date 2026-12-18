import {
  ApiError,
  chatControllerStartV1,
  ticketsControllerPresignOpeningAttachmentV1,
  useKnowledgeControllerListArticlesV1,
  useTicketsControllerListV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { getDocumentAsync } from 'expo-document-picker';
import { router } from 'expo-router';
import { useOpeningSkipped } from '@/lib/attachments';
import { offerAfterQuestion } from '@/lib/push-offer';
import { AskView } from './ask-view';

jest.mock('@/lib/push-offer', () => ({
  offerAfterQuestion: jest.fn(),
}));

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  chatControllerStartV1: jest.fn(),
  ticketsControllerPresignOpeningAttachmentV1: jest.fn(),
  // Confirmed at upload: the path it answers is what the send carries.
  ticketsControllerConfirmAttachmentUploadV1: jest.fn(
    ({ objectPath }: { objectPath: string }) =>
      Promise.resolve({
        success: true,
        data: { objectPath: objectPath.replace('/', '/confirmed/') },
      }),
  ),
  useKnowledgeControllerListArticlesV1: jest.fn(),
  useTicketsControllerListV1: jest.fn(),
}));
let mockParams: { question?: string } = {};
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn(), setParams: jest.fn() },
  useLocalSearchParams: () => mockParams,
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
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const start = jest.mocked(chatControllerStartV1);
const presign = jest.mocked(ticketsControllerPresignOpeningAttachmentV1);
const flush = () => act(() => new Promise((done) => setTimeout(done, 0)));

/** Attaches `receipt.pdf` through the sheet's Files. */
async function attachReceipt() {
  jest.mocked(getDocumentAsync).mockResolvedValue({
    canceled: false,
    assets: [
      {
        uri: 'file:///cache/receipt.pdf',
        name: 'receipt.pdf',
        mimeType: 'application/pdf',
        size: 2048,
      },
    ],
  } as never);
  await fireEvent.press(screen.getByTestId('attach'));
  await fireEvent.press(screen.getByText('Files'));
  await flush();
}

async function renderAsk() {
  await render(
    <QueryClientProvider client={new QueryClient()}>
      <AskView />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = {};
  jest.mocked(useKnowledgeControllerListArticlesV1).mockReturnValue({
    data: { data: { meta: { totalItems: 4 }, items: [] } },
  } as never);
  jest.mocked(useTicketsControllerListV1).mockReturnValue({
    data: { data: { items: [], meta: { totalItems: 0 } } },
  } as never);
});

describe('AskView', () => {
  it('takes a question up to the server’s 20,000 characters', async () => {
    await renderAsk();
    expect(screen.getByTestId('question')).toHaveProp('maxLength', 20_000);
  });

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
    start.mockResolvedValue({
      data: { id: 't1', skippedAttachments: [] },
    } as never);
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
      attachments: [],
    });
    // A reply is what they wait for now: the thread offers notifications.
    expect(offerAfterQuestion).toHaveBeenCalled();
  });

  it('offers notifications only once a question is sent', async () => {
    start.mockRejectedValue(new Error('down'));
    await renderAsk();
    await fireEvent.changeText(screen.getByTestId('question'), 'Where is it?');
    await fireEvent.press(screen.getByTestId('ask'));

    expect(
      await screen.findByText('Couldn’t send your question'),
    ).toBeOnTheScreen();
    expect(offerAfterQuestion).not.toHaveBeenCalled();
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

  it('sends the files attached, once uploaded, and leaves the skipped ones for the ticket', async () => {
    presign.mockResolvedValue({
      data: {
        uploadUrl: 'https://storage.test/u',
        uploadMethod: 'PUT',
        uploadHeaders: { 'Content-Type': 'application/pdf' },
        objectPath: 'openings/receipt.pdf',
        expiresAt: '2026-12-08T10:00:00Z',
      },
    } as never);
    start.mockResolvedValue({
      data: { id: 't7', skippedAttachments: ['receipt.pdf'] },
    } as never);
    await renderAsk();
    await fireEvent.changeText(
      screen.getByTestId('question'),
      'Can I claim this monitor?',
    );
    await attachReceipt();
    expect(presign).toHaveBeenCalledWith({
      fileName: 'receipt.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 2048,
    });
    expect(screen.getByText('2 KB')).toBeOnTheScreen();
    expect(screen.getByLabelText('Remove receipt.pdf')).toBeOnTheScreen();

    await fireEvent.press(screen.getByTestId('ask'));
    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith('/tickets/t7'),
    );
    expect(start).toHaveBeenCalledWith({
      title: 'Can I claim this monitor?',
      message: 'Can I claim this monitor?',
      attachments: [
        {
          objectPath: 'openings/confirmed/receipt.pdf',
          fileName: 'receipt.pdf',
        },
      ],
    });
    // The box is empty for the next question.
    expect(screen.queryByLabelText('Remove receipt.pdf')).toBeNull();
    expect(
      (await renderHook(() => useOpeningSkipped('t7'))).result.current,
    ).toEqual(['receipt.pdf']);
  });

  it('holds Ask while a file uploads', async () => {
    presign.mockReturnValue(new Promise(() => undefined));
    await renderAsk();
    await fireEvent.changeText(
      screen.getByTestId('question'),
      'Can I claim this monitor?',
    );
    await attachReceipt();
    expect(screen.getByText('Uploading… 0%')).toBeOnTheScreen();
    expect(screen.getByTestId('ask')).toBeDisabled();
  });

  it('shows the newest articles from the knowledge base, with Browse articles', async () => {
    jest.mocked(useKnowledgeControllerListArticlesV1).mockReturnValue({
      data: {
        data: {
          meta: { totalItems: 9 },
          items: [
            {
              id: 'a1',
              title: 'Expenses FAQ',
              updatedAt: '2026-09-28T09:00:00Z',
              chunkCount: 2,
            },
          ],
        },
      },
    } as never);
    await renderAsk();

    expect(
      jest.mocked(useKnowledgeControllerListArticlesV1),
    ).toHaveBeenCalledWith({
      page: 1,
      limit: 3,
      sortBy: 'updatedAt',
      sortOrder: 'DESC',
    });
    expect(screen.getByText('From the knowledge base')).toBeOnTheScreen();
    await fireEvent.press(
      screen.getByLabelText('Expenses FAQ, updated Sep 28, 2026'),
    );
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/knowledge/[articleId]',
      params: { articleId: 'a1' },
    });
    await fireEvent.press(screen.getByText('Browse articles'));
    expect(router.navigate).toHaveBeenCalledWith('/knowledge');
  });

  it('says there are no articles yet, with nothing to browse', async () => {
    jest.mocked(useKnowledgeControllerListArticlesV1).mockReturnValue({
      data: { data: { meta: { totalItems: 0 }, items: [] } },
    } as never);
    await renderAsk();
    expect(screen.getByText('No articles yet.')).toBeOnTheScreen();
    expect(screen.queryByText('Browse articles')).toBeNull();
  });

  it('opens with a question handed over from Knowledge', async () => {
    mockParams = { question: 'Parking spaces' };
    await renderAsk();
    expect(screen.getByTestId('question')).toHaveProp(
      'value',
      'Parking spaces',
    );
    expect(router.setParams).toHaveBeenCalledWith({ question: undefined });
  });
});
