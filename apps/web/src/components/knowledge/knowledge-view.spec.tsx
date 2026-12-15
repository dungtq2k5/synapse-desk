import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fail, ok, stubApi, type Reply } from '@/test/api';
import { KnowledgeView } from './knowledge-view';

const push = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const paged = (items: unknown[], meta: object = {}) =>
  ok({
    items,
    meta: {
      currentPage: 1,
      itemsPerPage: 8,
      totalItems: items.length,
      totalPages: 1,
      itemCount: items.length,
      ...meta,
    },
  });

const ARTICLE = {
  id: 'd1',
  title: 'Remote Work Policy.pdf',
  updatedAt: '2026-10-02T09:00:00Z',
  chunkCount: 12,
};
const CHUNK = {
  chunkId: 'c1',
  documentId: 'd1',
  documentTitle: 'Remote Work Policy.pdf',
  pageNumber: 4,
  chunkIndex: 7,
  contentText: 'The allowance resets on 1 January.',
  score: 0.9,
  vectorPointId: 'v1',
};
const ANSWER = {
  content: 'It resets on **1 January** [1].',
  status: 'DOC_ANSWER',
  citations: [
    {
      chunkId: 'c1',
      documentId: 'd1',
      documentTitle: 'Remote Work Policy.pdf',
      pageNumber: 4,
      vectorPointId: 'v1',
    },
  ],
  generationId: 'g1',
};

function show({
  articles = paged([ARTICLE]),
  search = ok({ chunks: [CHUNK], degraded: null }),
  ask = ok(ANSWER),
}: {
  articles?: Reply;
  search?: Reply;
  /** A reply, or a function that answers each ask in turn. */
  ask?: Parameters<typeof stubApi>[0][string];
} = {}) {
  const calls = stubApi({
    'GET /api/v1/organizations/current': ok({ id: 'o1', name: 'Northwind' }),
    'GET /api/v1/knowledge/articles': articles,
    'POST /api/v1/knowledge/search': search,
    'POST /api/v1/knowledge/ask': ask,
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <KnowledgeView />
    </QueryClientProvider>,
  );
  return { calls, user: userEvent.setup() };
}

const search = async (
  user: ReturnType<typeof userEvent.setup>,
  query = 'When does the allowance reset?',
) =>
  user.type(
    screen.getByRole('searchbox', { name: 'Search the knowledge base' }),
    query,
  );

const posts = (calls: ReturnType<typeof stubApi>, path: string) =>
  calls.filter(({ method, url }) => method === 'POST' && url.endsWith(path));

afterEach(() => {
  push.mockReset();
  sessionStorage.clear();
});

describe('Knowledge', () => {
  it('lists the articles before a search', async () => {
    show();

    expect(
      await screen.findByRole('link', { name: 'Remote Work Policy.pdf' }),
    ).toHaveAttribute('href', '/knowledge/articles/d1');
    expect(screen.getByText('Showing 1–1 of 1')).toBeInTheDocument();
  });

  it('typing only searches: the passages follow, and no answer is spent', async () => {
    const { calls, user } = show();
    const field = screen.getByRole('searchbox', {
      name: 'Search the knowledge base',
    });

    // Three pauses on the way to one question: three searches, no answers.
    for (const words of ['When does', ' the allowance', ' reset?']) {
      await user.type(field, words);
      await waitFor(() =>
        expect(posts(calls, '/knowledge/search').at(-1)?.body).toEqual({
          query: field.getAttribute('value')?.trim(),
        }),
      );
    }

    expect(posts(calls, '/knowledge/search').length).toBeGreaterThan(1);
    expect(posts(calls, '/knowledge/ask')).toHaveLength(0);
    expect(screen.queryByRole('region', { name: 'AI answer' })).toBeNull();
    expect(
      screen.getByText(
        'Passages update as you type. Press Enter to ask AI about it.',
      ),
    ).toBeInTheDocument();
  });

  it('Enter asks once: the answer on top, the passages with the query’s words marked', async () => {
    const { calls, user } = show();
    await search(user);
    await user.keyboard('{Enter}');
    // At once, not after the typing pause: Enter settles the passages too.
    expect(
      screen.getByRole('region', { name: 'AI answer' }),
    ).toBeInTheDocument();

    const answer = await screen.findByRole('region', { name: 'AI answer' });
    expect(
      await within(answer).findByText('From 1 source in Northwind’s documents'),
    ).toBeInTheDocument();
    expect(
      within(answer).getByRole('link', {
        name: '[1] Remote Work Policy.pdf, p. 4',
      }),
    ).toHaveAttribute('href', '/knowledge/articles/d1?passage=c1');

    const passages = screen.getByRole('region', { name: 'Passages' });
    expect(within(passages).getByText('1 passage')).toBeInTheDocument();
    expect(
      within(passages).getByRole('link', { name: 'Remote Work Policy.pdf' }),
    ).toHaveAttribute('href', '/knowledge/articles/d1?passage=c1');
    // "reset" marks "resets"; "the" and "when" aren't marked.
    expect(
      [...passages.querySelectorAll('mark')].map((mark) => mark.textContent),
    ).toEqual(['allowance', 'resets']);
    // The hint and the button step aside while the answer shows.
    expect(screen.queryByText(/Press Enter to ask AI/)).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Ask AI about this' }),
    ).toBeNull();

    // Enter before the pause settled the passages too: one search, one ask.
    expect(posts(calls, '/knowledge/search')).toHaveLength(1);
    expect(posts(calls, '/knowledge/ask')).toHaveLength(1);
    expect(posts(calls, '/knowledge/ask')[0].body).toEqual({
      message: 'When does the allowance reset?',
    });

    // The same question again costs nothing.
    await user.keyboard('{Enter}');
    expect(posts(calls, '/knowledge/ask')).toHaveLength(1);
  });

  it('editing hides the answer and offers to ask again, with no request', async () => {
    const { calls, user } = show();
    await search(user);
    await user.keyboard('{Enter}');
    await screen.findByRole('region', { name: 'AI answer' });

    await user.type(
      screen.getByRole('searchbox', { name: 'Search the knowledge base' }),
      ' Exactly?',
    );

    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'AI answer' })).toBeNull(),
    );
    const again = await screen.findByRole('button', {
      name: 'Ask AI about this',
    });
    expect(posts(calls, '/knowledge/ask')).toHaveLength(1);

    await user.click(again);
    expect(
      await screen.findByRole('region', { name: 'AI answer' }),
    ).toBeInTheDocument();
    expect(posts(calls, '/knowledge/ask')).toHaveLength(2);
  });

  it('a miss offers to ask it as a conversation, with the same question', async () => {
    const { user } = show({
      ask: ok({ ...ANSWER, status: 'DOC_MISSING', citations: [] }),
    });
    await search(user, 'Can I expense a desk for my partner?');
    await user.keyboard('{Enter}');

    expect(
      await screen.findByText('I couldn’t find this in Northwind’s documents.'),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'Ask as a conversation' }),
    );
    expect(push).toHaveBeenCalledWith('/ask');
    expect(sessionStorage.getItem('synapsedesk.ask')).toBe(
      'Can I expense a desk for my partner?',
    );
  });

  it('no passages: the AI can still be asked', async () => {
    const { calls, user } = show({
      search: ok({ chunks: [], degraded: null }),
    });
    await search(user, 'parking permit');

    await screen.findByRole('heading', {
      name: 'No passages match “parking permit”',
    });
    await user.click(screen.getByRole('button', { name: 'Ask AI about this' }));

    expect(
      await screen.findByRole('region', { name: 'AI answer' }),
    ).toBeInTheDocument();
    expect(posts(calls, '/knowledge/ask')).toHaveLength(1);
  });

  it('without the allowance, the card steps aside and the passages stay', async () => {
    const { user } = show({ ask: fail(402, 'Payment required') });
    await search(user);
    await user.keyboard('{Enter}');

    expect(
      await screen.findByText(/AI answers aren’t available on your plan/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'AI answer' })).toBeNull();
    expect(screen.getByText('1 passage')).toBeInTheDocument();
  });

  it('Enter on a failed answer asks again', async () => {
    let asks = 0;
    const { calls, user } = show({
      ask: () =>
        ++asks === 1 ? fail(500, 'Internal server error!') : ok(ANSWER),
    });
    await search(user);
    await user.keyboard('{Enter}');
    expect(
      await screen.findByText(/Couldn’t get an answer/),
    ).toBeInTheDocument();
    // A failed answer doesn't take the passages down.
    expect(screen.getByText('1 passage')).toBeInTheDocument();

    await user.keyboard('{Enter}');

    expect(
      await within(
        await screen.findByRole('region', { name: 'AI answer' }),
      ).findByText('From 1 source in Northwind’s documents'),
    ).toBeInTheDocument();
    expect(posts(calls, '/knowledge/ask')).toHaveLength(2);
  });

  it('notes a limited search', async () => {
    const { user } = show({
      search: ok({ chunks: [CHUNK], degraded: 'LEXICAL_ONLY' }),
    });
    await search(user);

    expect(
      await screen.findByText(
        'Search was limited, so these may be less relevant.',
      ),
    ).toBeInTheDocument();
  });

  it('says a failed search is ours, and an answer can still be asked', async () => {
    const { user } = show({ search: fail(500, 'Internal server error!') });
    await search(user);

    expect(
      await screen.findByText('Couldn’t search the knowledge base'),
    ).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(
      await screen.findByRole('region', { name: 'AI answer' }),
    ).toBeInTheDocument();
  });

  it('with no documents yet, says so', async () => {
    show({ articles: paged([]) });

    expect(await screen.findByText('No documents yet')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Ask a question' }),
    ).toHaveAttribute('href', '/ask');
  });

  it('Esc clears the search and the question, and the articles come back', async () => {
    const { calls, user } = show();
    await search(user);
    await user.keyboard('{Enter}');
    await screen.findByRole('region', { name: 'AI answer' });

    await user.keyboard('{Escape}');
    expect(
      await screen.findByRole('heading', { name: 'Articles' }),
    ).toBeInTheDocument();

    // The same words again aren't an answered question: nothing is shown or
    // spent until they're asked.
    await search(user);
    await screen.findByRole('button', { name: 'Ask AI about this' });
    expect(screen.queryByRole('region', { name: 'AI answer' })).toBeNull();
    expect(posts(calls, '/knowledge/ask')).toHaveLength(1);
  });
});
