import {
  ApiError,
  knowledgeControllerAskV1,
  knowledgeControllerSearchV1,
  useKnowledgeControllerListArticlesV1,
  type KnowledgeArticleResponseDto,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { router } from 'expo-router';
import { KnowledgeView } from './knowledge-view';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  knowledgeControllerAskV1: jest.fn(),
  knowledgeControllerSearchV1: jest.fn(),
  useKnowledgeControllerListArticlesV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), navigate: jest.fn() },
}));
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      me: { organizationName: 'Northwind Health' },
    },
  }),
}));

const search = jest.mocked(knowledgeControllerSearchV1);
const askAi = jest.mocked(knowledgeControllerAskV1);
const list = jest.mocked(useKnowledgeControllerListArticlesV1);
const refetch = jest.fn();

const article = (n: number): KnowledgeArticleResponseDto => ({
  id: `a${n}`,
  title: `Article ${n}`,
  updatedAt: '2026-10-02T09:00:00Z',
  chunkCount: 3,
});

/** The articles' answer: `items` of `total`, or an error before any. */
function articles(
  items: KnowledgeArticleResponseDto[] | null,
  total = items?.length ?? 0,
  currentPage = 1,
) {
  list.mockReturnValue({
    data: items
      ? {
          data: {
            items,
            meta: {
              totalItems: total,
              itemCount: items.length,
              itemsPerPage: 8,
              totalPages: Math.ceil(total / 8),
              currentPage,
            },
          },
        }
      : undefined,
    isError: !items,
    refetch,
  } as never);
}

const chunk = {
  chunkId: 'c1',
  documentId: 'd1',
  documentTitle: 'Remote Work Policy.pdf',
  pageNumber: 4,
  contentText:
    'Each employee has a home-office\nallowance that resets on the first of January.',
};

const flush = () => act(() => new Promise((done) => setTimeout(done, 0)));

/** Each test's cache, emptied after it so no query's timer outlives it. */
let queryClient: QueryClient;
afterEach(() => queryClient.clear());

async function renderView() {
  queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  await render(
    <QueryClientProvider client={queryClient}>
      <KnowledgeView />
    </QueryClientProvider>,
  );
}

/** Types `text` and waits out the pause before the passages are asked for. */
async function type(text: string) {
  await fireEvent.changeText(screen.getByTestId('knowledge-search'), text);
  await act(() => new Promise((done) => setTimeout(done, 450)));
  await flush();
}

beforeEach(() => {
  jest.clearAllMocks();
  articles([article(1)]);
  search.mockResolvedValue({
    data: { chunks: [chunk], degraded: null },
  } as never);
});

describe('KnowledgeView', () => {
  it('lists the articles before a search, newest change first, paged by 8', async () => {
    articles([article(1), article(2)], 10);
    await renderView();

    expect(
      screen.getByText(
        'Search Northwind Health’s documents. Ask AI for an answer drawn from the passages it finds.',
      ),
    ).toBeOnTheScreen();
    expect(list).toHaveBeenLastCalledWith(
      {
        page: 1,
        limit: 8,
        sortBy: 'updatedAt',
        sortOrder: 'DESC',
        searchTerm: undefined,
      },
      expect.anything(),
    );
    expect(screen.getByText('Showing 1–2 of 10')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Next'));
    expect(list.mock.calls.at(-1)?.[0]).toMatchObject({ page: 2 });
    await fireEvent.press(
      screen.getByLabelText('Article 1, updated Oct 2, 2026'),
    );
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/knowledge/[articleId]',
      params: { articleId: 'a1' },
    });
  });

  it('filters by title once typing pauses, from the first page', async () => {
    articles([article(1)], 30);
    await renderView();
    await fireEvent.press(screen.getByText('Next'));
    expect(list.mock.calls.at(-1)?.[0]).toMatchObject({ page: 2 });

    await fireEvent.changeText(screen.getByTestId('article-filter'), 'FA');

    await fireEvent.changeText(screen.getByTestId('article-filter'), ' FAQ ');
    await waitFor(() =>
      expect(list.mock.calls.at(-1)?.[0]).toMatchObject({
        searchTerm: 'FAQ',
        page: 1,
      }),
    );
    expect(list.mock.calls.map(([params]) => params?.searchTerm)).not.toContain(
      'FA',
    );
  });

  it('says when there are no documents at all, and offers Ask', async () => {
    articles([], 0);
    await renderView();
    expect(screen.getByText('No documents yet')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Ask a question'));
    expect(router.navigate).toHaveBeenCalledWith('/');
  });

  it('says no articles match a filter, keeping the filter', async () => {
    articles([], 3);
    await renderView();
    expect(screen.getByText('No articles yet.')).toBeOnTheScreen();
    expect(screen.queryByTestId('article-filter')).toBeNull();
  });

  it('says the list didn’t load, in the card, and tries again', async () => {
    articles(null);
    await renderView();
    expect(
      screen.getByText(
        'Something went wrong on our side. Try again in a moment.',
      ),
    ).toHaveProp('role', 'alert');
    await fireEvent.press(screen.getByText('Try again'));
    expect(refetch).toHaveBeenCalled();
  });

  it('shows the passages once typing pauses, the query’s words marked, each opening its place', async () => {
    await renderView();
    // Typed on, so only the last text is sent.
    await fireEvent.changeText(
      screen.getByTestId('knowledge-search'),
      'When does',
    );
    await type('When does the allowance reset?');

    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith(
      { query: 'When does the allowance reset?' },
      expect.anything(),
    );
    expect(askAi).not.toHaveBeenCalled();
    expect(screen.getByText('1 passage')).toBeOnTheScreen();
    expect(screen.getByText('allowance').props.className).toContain(
      'underline',
    );
    // As large as the passage it's in: a `Text` starts from its own size.
    const size = (words: string | RegExp) =>
      String(screen.getByText(words).props.className)
        .split(' ')
        .filter((name) => /^text-(xs|sm|base|lg|xl)$/.test(name));
    expect(size('allowance')).toEqual(size(/^Each employee has/));
    // A question word isn't marked.
    expect(screen.queryByText('the')).toBeNull();
    // One paragraph, its line breaks as spaces.
    expect(
      screen.getByText(/^Each employee has a home-office allowance/, {
        normalizer: (text) => text,
      }),
    ).toBeOnTheScreen();
    expect(screen.getByText('resets')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Passages update as you type. Press Enter to ask AI about it.',
      ),
    ).toBeOnTheScreen();

    await fireEvent.press(
      screen.getByLabelText('Remote Work Policy.pdf, p. 4'),
    );
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/knowledge/[articleId]',
      params: { articleId: 'd1', passage: 'c1' },
    });
  });

  it('asks the AI only on the search key, and shows its answer with its sources', async () => {
    askAi.mockResolvedValue({
      data: {
        status: 'DOC_ANSWER',
        content: 'It resets on **1 January** [1].',
        citations: [
          {
            chunkId: 'c1',
            documentId: 'd1',
            documentTitle: 'Remote Work Policy.pdf',
            pageNumber: 4,
          },
        ],
      },
    } as never);
    await renderView();
    await fireEvent.changeText(
      screen.getByTestId('knowledge-search'),
      'When does it reset?',
    );
    await fireEvent(screen.getByTestId('knowledge-search'), 'submitEditing');
    await flush();

    expect(askAi).toHaveBeenCalledWith(
      { message: 'When does it reset?' },
      expect.anything(),
    );
    // The passages follow at once, not after the pause.
    expect(search).toHaveBeenCalledWith(
      { query: 'When does it reset?' },
      expect.anything(),
    );
    expect(
      screen.getByText('From 1 source in Northwind Health’s documents'),
    ).toBeOnTheScreen();
    expect(screen.getByText('1 January')).toBeOnTheScreen();
    expect(screen.queryByTestId('ask-ai')).toBeNull();
    await fireEvent.press(
      screen.getByLabelText('[1] Remote Work Policy.pdf, p. 4'),
    );
    expect(router.push).toHaveBeenCalledWith({
      pathname: '/knowledge/[articleId]',
      params: { articleId: 'd1', passage: 'c1' },
    });
  });

  it('hands a question the documents don’t cover to Ask', async () => {
    askAi.mockResolvedValue({
      data: { status: 'DOC_MISSING', content: '', citations: [] },
    } as never);
    await renderView();
    await type('Parking spaces');
    await fireEvent.press(screen.getByTestId('ask-ai'));
    await flush();

    expect(
      screen.getByText('I couldn’t find this in Northwind Health’s documents.'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Ask as a conversation'));
    expect(router.navigate).toHaveBeenCalledWith({
      pathname: '/',
      params: { question: 'Parking spaces' },
    });
  });

  it('says a refused question can’t be answered here', async () => {
    askAi.mockResolvedValue({
      data: { status: 'REFUSED', content: '', citations: [] },
    } as never);
    await renderView();
    await type('Tell me a joke');
    await fireEvent.press(screen.getByTestId('ask-ai'));
    await flush();
    expect(screen.getByText('I can’t answer that here.')).toBeOnTheScreen();
  });

  it('steps aside for one line at the plan’s cap', async () => {
    askAi.mockRejectedValue(new ApiError(402, null));
    await renderView();
    await type('allowance');
    await fireEvent.press(screen.getByTestId('ask-ai'));
    await flush();
    expect(
      screen.getByText(
        'AI answers aren’t available on your plan right now. The passages below still match your search.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('1 passage')).toBeOnTheScreen();
  });

  it('says the answer failed, and asks again on Try again or the search key', async () => {
    askAi.mockRejectedValueOnce(new Error('offline'));
    askAi.mockResolvedValue({
      data: { status: 'REFUSED', content: '', citations: [] },
    } as never);
    await renderView();
    await type('allowance');
    await fireEvent(screen.getByTestId('knowledge-search'), 'submitEditing');
    await flush();

    expect(
      screen.getByText(
        'Couldn’t get an answer. The passages below still match your search.',
      ),
    ).toBeOnTheScreen();
    await fireEvent(screen.getByTestId('knowledge-search'), 'submitEditing');
    await flush();
    expect(askAi).toHaveBeenCalledTimes(2);
    expect(screen.getByText('I can’t answer that here.')).toBeOnTheScreen();
  });

  it('with no passages, still offers Ask AI, and Browse articles clears the search', async () => {
    search.mockResolvedValue({ data: { chunks: [], degraded: null } } as never);
    await renderView();
    await type('zzz');

    expect(screen.getByText('No passages match “zzz”')).toBeOnTheScreen();
    expect(screen.getByTestId('ask-ai')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Browse articles'));
    expect(screen.getByTestId('knowledge-search')).toHaveProp('value', '');
    expect(screen.getByText('Articles')).toBeOnTheScreen();
  });

  it('says when search was limited', async () => {
    search.mockResolvedValue({
      data: { chunks: [chunk], degraded: 'LEXICAL_ONLY' },
    } as never);
    await renderView();
    await type('allowance');
    expect(
      screen.getByText('Search was limited, so these may be less relevant.'),
    ).toBeOnTheScreen();
  });

  it('says the search failed, and tries again', async () => {
    search.mockRejectedValueOnce(new Error('offline'));
    await renderView();
    await type('allowance');
    expect(
      screen.getByText('Couldn’t search the knowledge base'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Try again'));
    await flush();
    expect(screen.getByText('1 passage')).toBeOnTheScreen();
  });
});
