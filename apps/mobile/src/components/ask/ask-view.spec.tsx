import {
  ApiError,
  chatControllerStartV1,
  customFetch,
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
import { AccessibilityInfo } from 'react-native';
import { useOpeningSkipped } from '@/lib/attachments';
import { offerAfterQuestion } from '@/lib/push-offer';
import { AskView } from './ask-view';

let mockId = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `uuid-${++mockId}` }));
jest.mock('@/lib/push-offer', () => ({
  offerAfterQuestion: jest.fn(),
}));

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  chatControllerStartV1: jest.fn(),
  ticketsControllerPresignOpeningAttachmentV1: jest.fn(),
  customFetch: jest.fn(),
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
const mockNavigation = { getState: () => ({ type: 'tab' }) };
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  // On screen until it unmounts.
  useFocusEffect: (effect: () => () => void) =>
    jest
      .requireActual<typeof import('react')>('react')
      .useEffect(effect, [effect]),
  router: { push: jest.fn(), navigate: jest.fn(), setParams: jest.fn() },
  useLocalSearchParams: () => mockParams,
}));
let mockPermissions: string[] = [];
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      warning: null,
      me: {
        user: { id: 'priya', fullName: 'Priya Shah', email: 'p@n.health' },
        organizationName: 'Northwind Health',
        permissionCodes: mockPermissions,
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
  mockId = 0;
  mockPermissions = [];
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

  it('names My requests to an agent too, the list the app has for every role', async () => {
    mockPermissions = ['ticket.read.all'];
    await renderAsk();
    expect(
      screen.getByText(
        'Answers come from Northwind Health’s documents. Your question becomes a ticket in My requests, with you as the requester.',
      ),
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
    expect(screen.queryByText(/Tickets/)).toBeNull();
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
      clientRequestId: 'uuid-1',
    });
    // A reply is what they wait for now: the thread offers notifications.
    expect(offerAfterQuestion).toHaveBeenCalled();
  });

  it('offers notifications only once a question is sent; a refused one is said at once, not retried', async () => {
    start.mockRejectedValue(new ApiError(400, null));
    await renderAsk();
    await fireEvent.changeText(screen.getByTestId('question'), 'Where is it?');
    await fireEvent.press(screen.getByTestId('ask'));

    expect(
      await screen.findByText('Couldn’t send your question'),
    ).toBeOnTheScreen();
    expect(start).toHaveBeenCalledTimes(1);
    expect(offerAfterQuestion).not.toHaveBeenCalled();
  });

  describe('when a send gets no answer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    /** Lets `sendQuestion`'s waits pass. */
    const waitOut = (ms: number) =>
      act(() => jest.advanceTimersByTimeAsync(ms));

    it('sends it again with the same id, and opens what the retry made', async () => {
      start
        .mockRejectedValueOnce(new TypeError('Network request failed'))
        .mockRejectedValueOnce(new ApiError(503, null))
        .mockResolvedValueOnce({
          data: { id: 't2', skippedAttachments: [] },
        } as never);
      await renderAsk();
      await fireEvent.changeText(
        screen.getByTestId('question'),
        'Where is the expenses policy?',
      );
      await fireEvent.press(screen.getByTestId('ask'));
      await waitOut(1_000);
      await waitOut(4_000);

      expect(router.push).toHaveBeenCalledWith('/tickets/t2');
      expect(start).toHaveBeenCalledTimes(3);
      expect(
        new Set(start.mock.calls.map(([body]) => body.clientRequestId)),
      ).toEqual(new Set(['uuid-1']));
      expect(screen.queryByText('Couldn’t send your question')).toBeNull();
    });

    it('says the question is still being sent past the last retry, linking My requests, and keeps its id for the next try', async () => {
      start.mockRejectedValue(new ApiError(504, null));
      await renderAsk();
      await fireEvent.changeText(
        screen.getByTestId('question'),
        'Where is the expenses policy?',
      );
      await fireEvent.press(screen.getByTestId('ask'));
      await waitOut(1_000);
      await waitOut(4_000);
      await waitOut(10_000);

      expect(start).toHaveBeenCalledTimes(4);
      expect(
        screen.getByText('Your question is still being sent'),
      ).toBeOnTheScreen();
      expect(
        screen.getByText(
          /, with its answer\. There’s no need to ask it again\./,
        ),
      ).toBeOnTheScreen();
      expect(screen.queryByText('Couldn’t send your question')).toBeNull();
      expect(
        jest.mocked(AccessibilityInfo.announceForAccessibility),
      ).toHaveBeenCalledWith('Your question is still being sent');
      // Not cleared: the person may send it again, under the same id.
      expect(screen.getByTestId('question')).toHaveDisplayValue(
        'Where is the expenses policy?',
      );
      await fireEvent.press(screen.getByRole('link', { name: 'My requests' }));
      expect(router.navigate).toHaveBeenCalledWith('/requests');

      start.mockReset();
      start.mockResolvedValue({
        data: { id: 't3', skippedAttachments: [] },
      } as never);
      await fireEvent.press(screen.getByTestId('ask'));
      await waitOut(0);
      expect(start.mock.calls[0][0].clientRequestId).toBe('uuid-1');
    });

    it('links an agent to the same list, which the app calls My requests for every role', async () => {
      mockPermissions = ['ticket.read.all'];
      start.mockRejectedValue(new ApiError(504, null));
      await renderAsk();
      // An agent's Ask: their question becomes a ticket.
      expect(
        screen.getByText(/Your question becomes a ticket/),
      ).toBeOnTheScreen();
      await fireEvent.changeText(
        screen.getByTestId('question'),
        'Where is the expenses policy?',
      );
      await fireEvent.press(screen.getByTestId('ask'));
      await waitOut(15_000);

      expect(
        screen.getByText('Your question is still being sent'),
      ).toBeOnTheScreen();
      await fireEvent.press(screen.getByRole('link', { name: 'My requests' }));
      expect(router.navigate).toHaveBeenCalledWith('/requests');
    });

    it('gives a changed question a new id', async () => {
      start.mockRejectedValue(new ApiError(400, null));
      await renderAsk();
      await fireEvent.changeText(
        screen.getByTestId('question'),
        'Where is the expenses policy?',
      );
      await fireEvent.press(screen.getByTestId('ask'));
      await waitOut(0);
      await fireEvent.changeText(
        screen.getByTestId('question'),
        'Where is the travel policy?',
      );
      await fireEvent.press(screen.getByTestId('ask'));
      await waitOut(0);

      expect(start.mock.calls.map(([body]) => body.clientRequestId)).toEqual([
        'uuid-1',
        'uuid-2',
      ]);
    });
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
      clientRequestId: 'uuid-1',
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

describe('AskView dictation', () => {
  let time = Date.now();
  /** Presses `after` ms past the last press: by default no double tap. */
  const press = async (id: string, after = 1_000) => {
    time += after;
    const now = jest.spyOn(Date, 'now').mockReturnValue(time);
    await fireEvent.press(screen.getByTestId(id));
    await flush();
    now.mockRestore();
  };

  it('puts what was said in the box, unsent, titled as if it were typed', async () => {
    jest.mocked(customFetch).mockResolvedValue({
      data: { text: 'Where is the expenses policy?' },
    });
    await renderAsk();
    // An empty box is where it's needed most.
    expect(screen.getByTestId('dictate')).toBeEnabled();
    await press('dictate');

    // The bar takes the footer's place, and the box is locked.
    expect(screen.getByTestId('stop-recording')).toBeOnTheScreen();
    expect(screen.getByTestId('attach')).toBeDisabled();
    for (const id of ['ask', 'dictate']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.getByTestId('question')).toHaveProp('editable', false);

    await press('stop-recording');
    expect(screen.getByTestId('question')).toHaveProp(
      'value',
      'Where is the expenses policy?',
    );
    expect(screen.getByTestId('question')).toHaveProp('editable', true);
    expect(
      screen.getByText(/saved as “Where is the expenses policy\?”/),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('ask')).toBeEnabled();
    expect(start).not.toHaveBeenCalled();
    const [, init] = jest.mocked(customFetch).mock.calls[0] ?? [];
    expect((init?.body as FormData).get('surface')).toBe('ASK');
  });

  it('is off while the question is sending', async () => {
    start.mockReturnValue(new Promise(() => undefined));
    await renderAsk();
    await fireEvent.changeText(
      screen.getByTestId('question'),
      'Where is the expenses policy?',
    );
    await press('ask');
    expect(screen.getByTestId('dictate')).toBeDisabled();
  });

  it('sending the question takes a dictation’s alert with it', async () => {
    jest
      .mocked(customFetch)
      .mockRejectedValue(
        new ApiError(503, { error: 'Voice transcription is busy!' }),
      );
    start.mockResolvedValue({
      data: { id: 't1', skippedAttachments: [] },
    } as never);
    await renderAsk();
    await press('dictate');
    await press('stop-recording');
    expect(screen.getByText('Voice transcription is busy!')).toBeOnTheScreen();
    await fireEvent.changeText(
      screen.getByTestId('question'),
      'Where is the expenses policy?',
    );
    await press('ask');
    expect(screen.queryByText('Voice transcription is busy!')).toBeNull();
  });

  it.each([
    ['a double tap on Cancel', false],
    ['Cancel tapped as the words arrive', true],
  ])('%s asks nothing, and Ask works after', async (_, arrives) => {
    let answer: (value: unknown) => void = () => undefined;
    jest
      .mocked(customFetch)
      .mockReturnValue(new Promise((done) => (answer = done)));
    start.mockReturnValue(new Promise(() => undefined));
    await renderAsk();
    await fireEvent.changeText(
      screen.getByTestId('question'),
      'Where is the expenses policy?',
    );
    await press('dictate');
    await press('stop-recording');
    if (arrives) {
      const now = jest.spyOn(Date, 'now').mockReturnValue(time);
      await act(() => Promise.resolve(answer({ data: { text: 'words' } })));
      now.mockRestore();
    } else await press('cancel-dictation');
    await press('ask', 499);
    expect(start).not.toHaveBeenCalled();
    await press('ask', 1);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
