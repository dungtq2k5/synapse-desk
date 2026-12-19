import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { QUESTION_RETRY_DELAYS_MS } from '@synapsedesk/client-logic';
import userEvent from '@testing-library/user-event';
import { sendFile } from '@/lib/upload';
import { fail, ok, stubApi, type Reply } from '@/test/api';
import { AskView, handOffQuestion } from './ask-view';
import { signedUploadHeaders } from '@synapsedesk/testing/upload';

const push = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
jest.mock('@/lib/upload', () => ({ sendFile: jest.fn() }));
const upload = jest.mocked(sendFile);

const PRIYA = { id: 'priya', fullName: 'Priya Shah', email: 'priya@acme.test' };
const UPDATED = new Date(Date.now() - 5 * 60_000).toISOString();

const paged = (items: unknown[]) =>
  ok({
    items,
    meta: {
      currentPage: 1,
      itemsPerPage: 3,
      totalItems: items.length,
      totalPages: 1,
      itemCount: items.length,
    },
  });

const REQUEST = {
  id: 't-1',
  ticketNumber: 1051,
  title: 'Does the allowance reset in January?',
  status: 'OPEN',
  source: 'CHAT',
  unreadCount: 1,
  updatedAt: UPDATED,
};
const ARTICLE = {
  id: 'd1',
  title: 'Remote Work Policy.pdf',
  updatedAt: '2026-10-02T09:00:00Z',
  chunkCount: 12,
};

function show({
  codes = [],
  requests = [REQUEST],
  articles = [ARTICLE],
  start = ok({ id: 't-9', ticketNumber: 1090, skippedAttachments: [] }, 201),
  confirm = ok({
    objectPath: 'organizations/o1/ticket-openings/priya/a.png',
    sizeBytes: 3,
    contentType: 'image/png',
  }),
}: {
  confirm?: Reply;
  codes?: string[];
  requests?: unknown[];
  articles?: unknown[];
  start?: Reply;
} = {}) {
  const calls = stubApi({
    'GET /api/v1/users/me': ok({
      user: PRIYA,
      permissionCodes: codes,
      departmentIds: [],
    }),
    'GET /api/v1/organizations/current': ok({ id: 'o1', name: 'Northwind' }),
    'GET /api/v1/tickets': paged(requests),
    'GET /api/v1/knowledge/articles': paged(articles),
    'POST /api/v1/chat/conversations': start,
    'POST /api/v1/tickets/attachments/upload-url': ok({
      uploadUrl: 'https://storage.test/put',
      uploadMethod: 'PUT',
      uploadHeaders: signedUploadHeaders('image/png', 3),
      objectPath: 'organizations/o1/ticket-openings/priya/pending/a.png',
      expiresAt: '2026-10-28T10:00:00Z',
    }),
    'POST /api/v1/tickets/attachments/confirm': confirm,
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AskView />
    </QueryClientProvider>,
  );
  return { calls, user: userEvent.setup() };
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Answers each POST in turn, the last one again after that. */
const inTurn = (...replies: Reply[]) => {
  let next = 0;
  return () => replies[Math.min(next++, replies.length - 1)];
};

const started = (calls: ReturnType<typeof stubApi>) =>
  calls.filter(({ method }) => method === 'POST');

afterEach(() => {
  push.mockReset();
  sessionStorage.clear();
});

describe('Ask', () => {
  it('shows the title it will save, sends it with the question, and opens the conversation', async () => {
    const { calls, user } = show();
    const box = screen.getByRole('textbox', { name: 'Your question' });
    await user.type(box, 'When does the allowance reset? I started in March.');

    expect(
      screen.getByText(
        'It’ll be saved as “When does the allowance reset?” in My requests.',
      ),
    ).toBeInTheDocument();
    expect(box).toHaveAccessibleDescription(
      'It’ll be saved as “When does the allowance reset?” in My requests.',
    );

    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(push).toHaveBeenCalledWith('/tickets/t-9'));
    expect(started(calls).map(({ body }) => body)).toEqual([
      {
        title: 'When does the allowance reset?',
        message: 'When does the allowance reset? I started in March.',
        attachments: [],
        clientRequestId: expect.stringMatching(UUID),
      },
    ]);
  });

  it('**attaches a file, holds Ask while it uploads**, sends its path, and leaves what didn’t attach for the thread', async () => {
    let finish = () => undefined as void;
    upload.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const { calls, user } = show({
      start: ok(
        { id: 't-9', ticketNumber: 1090, skippedAttachments: ['old.png'] },
        201,
      ),
    });
    await user.type(
      screen.getByRole('textbox', { name: 'Your question' }),
      'Why does this screen crash?',
    );
    await user.upload(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File(['png'], 'screen.png', { type: 'image/png' }),
    );

    // Uploading: the file's row shows, and Ask waits for it.
    expect(await screen.findByText('screen.png')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
    expect(calls.map(({ method, url }) => `${method} ${url}`)).toContain(
      'POST /api/v1/tickets/attachments/upload-url',
    );

    finish();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Ask' })).toBeEnabled(),
    );
    await user.click(screen.getByRole('button', { name: 'Ask' }));

    await waitFor(() => expect(push).toHaveBeenCalledWith('/tickets/t-9'));
    expect(started(calls).at(-1)?.body).toMatchObject({
      attachments: [
        {
          objectPath: 'organizations/o1/ticket-openings/priya/a.png',
          fileName: 'screen.png',
        },
      ],
    });
    // Left for the ticket page, which shows it under the question.
    expect(
      JSON.parse(sessionStorage.getItem('synapsedesk.opening-skipped')!),
    ).toEqual({ ticketId: 't-9', names: ['old.png'] });
  });

  /** Types a question and attaches one PNG, whose confirm answers `confirm`. */
  const attachWith = async (confirm: Reply) => {
    upload.mockResolvedValue(undefined);
    const shown = show({ confirm });
    await shown.user.type(
      screen.getByRole('textbox', { name: 'Your question' }),
      'Why does this screen crash?',
    );
    await shown.user.upload(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File(['png'], 'screen.png', { type: 'image/png' }),
    );
    return shown;
  };

  it('**confirms the file as its upload ends**, and a refused confirm shows the server’s reason, with Retry', async () => {
    const { calls } = await attachWith(
      fail(400, 'File content does not match its declared type!'),
    );

    expect(
      await screen.findByText('File content does not match its declared type!'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Upload failed.')).toBeNull();
    expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument();
    expect(
      calls.find(({ url }) => url === '/api/v1/tickets/attachments/confirm')
        ?.body,
    ).toEqual({
      objectPath: 'organizations/o1/ticket-openings/priya/pending/a.png',
    });
  });

  it('**a confirm that got no usable answer says only “Upload failed.”**, with Retry', async () => {
    await attachWith(fail(503, 'File storage is currently unavailable!'));

    expect(await screen.findByText('Upload failed.')).toBeInTheDocument();
    expect(
      screen.queryByText('File storage is currently unavailable!'),
    ).toBeNull();
    expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument();
  });

  it('refuses a file of a type it can’t take, without uploading it', async () => {
    const { calls } = show();
    // The picker filters by `accept`; a drop doesn't, so the check is ours.
    fireEvent.change(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      {
        target: {
          files: [
            new File(['exe'], 'tool.exe', { type: 'application/x-msdownload' }),
          ],
        },
      },
    );

    expect(await screen.findByText('tool.exe')).toBeInTheDocument();
    expect(calls.map(({ url }) => url)).not.toContain(
      '/api/v1/tickets/attachments/upload-url',
    );
  });

  it('refuses a question too short to title, and sends nothing', async () => {
    const { calls, user } = show();
    const box = screen.getByRole('textbox', { name: 'Your question' });
    await user.type(box, 'Hi');
    await user.click(screen.getByRole('button', { name: 'Ask' }));

    expect(
      screen.getByText('Ask a little more so we can help.'),
    ).toBeInTheDocument();
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(box).toHaveFocus();
    expect(started(calls)).toEqual([]);
  });

  it('says how long to wait after too many questions, and keeps the question', async () => {
    const { user } = show({
      start: fail(429, 'Too many', { 'Retry-After': '120' }),
    });
    const box = screen.getByRole('textbox', { name: 'Your question' });
    await user.type(box, 'Where is the expenses form?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many questionsYou’ve asked several questions in a short time. Try again in 2 minutes.',
    );
    expect(box).toHaveValue('Where is the expenses form?');
    expect(push).not.toHaveBeenCalled();
  });

  it('says a refusal it can’t retry is ours, and keeps the question', async () => {
    const { calls, user } = show({ start: fail(400, 'Bad request!') });
    const box = screen.getByRole('textbox', { name: 'Your question' });
    await user.type(box, 'Where is the expenses form?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Couldn’t send your question',
    );
    expect(started(calls)).toHaveLength(1);
    expect(box).toHaveValue('Where is the expenses form?');
  });

  describe('a question that gets no answer', () => {
    afterEach(() => jest.useRealTimers());

    /** Types a question, then asks it with the clock under the row's hand. */
    const ask = async (
      start: Reply | (() => Reply),
      question = 'Where is the expenses form?',
    ) => {
      const shown = show({ start: start as Reply });
      await shown.user.type(
        screen.getByRole('textbox', { name: 'Your question' }),
        question,
      );
      jest.useFakeTimers();
      fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
      return shown;
    };
    const ids = (calls: ReturnType<typeof stubApi>) =>
      started(calls).map(
        ({ body }) => (body as { clientRequestId: string }).clientRequestId,
      );

    it('is retried after a wait, with the same id, and opens the conversation', async () => {
      const { calls } = await ask(
        inTurn(
          fail(504, 'Gateway timeout!'),
          ok({ id: 't-9', ticketNumber: 1090, skippedAttachments: [] }, 201),
        ),
      );
      await act(() =>
        jest.advanceTimersByTimeAsync(QUESTION_RETRY_DELAYS_MS[0]),
      );

      await waitFor(() => expect(push).toHaveBeenCalledWith('/tickets/t-9'));
      expect(ids(calls)).toHaveLength(2);
      expect(new Set(ids(calls)).size).toBe(1);
      expect(ids(calls)[0]).toMatch(UUID);
    });

    it('still being sent past every retry: says so, points to My requests, and is no error', async () => {
      const { calls } = await ask(
        fail(409, 'This question is still being sent!'),
      );
      await act(() =>
        jest.advanceTimersByTimeAsync(
          QUESTION_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0),
        ),
      );

      expect(
        await screen.findByText('Your question is still being sent'),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'My requests' })).toHaveAttribute(
        'href',
        '/requests',
      );
      expect(screen.queryByText('Couldn’t send your question')).toBeNull();
      expect(ids(calls)).toHaveLength(QUESTION_RETRY_DELAYS_MS.length + 1);
      expect(new Set(ids(calls)).size).toBe(1);
      expect(push).not.toHaveBeenCalled();
    });

    it('for an agent it points to Tickets, at the queue', async () => {
      // `ask` takes the reply only; an agent's codes come through `show`.
      show({ codes: ['ticket.read.all'], start: fail(503, 'Unavailable!') });
      const user = userEvent.setup();
      await user.type(
        screen.getByRole('textbox', { name: 'Your question' }),
        'Where is the expenses form?',
      );
      jest.useFakeTimers();
      fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
      await act(() =>
        jest.advanceTimersByTimeAsync(
          QUESTION_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0),
        ),
      );

      expect(
        await screen.findByText('Your question is still being sent'),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Tickets' })).toHaveAttribute(
        'href',
        '/tickets',
      );
    });

    it('asked again unchanged it keeps its id; edited, it is a new question with a new one', async () => {
      const { calls } = await ask(fail(400, 'Bad request!'));
      await act(() => jest.advanceTimersByTimeAsync(0));
      jest.useRealTimers();
      const user = userEvent.setup();
      const box = screen.getByRole('textbox', { name: 'Your question' });

      await user.click(screen.getByRole('button', { name: 'Ask' }));
      await waitFor(() => expect(started(calls)).toHaveLength(2));
      await user.type(box, ' Thanks.');
      await user.click(screen.getByRole('button', { name: 'Ask' }));
      await waitFor(() => expect(started(calls)).toHaveLength(3));

      const [first, again, edited] = ids(calls);
      expect(again).toBe(first);
      expect(edited).not.toBe(first);
    });
  });

  it('lists the latest requests and the newest articles', async () => {
    show();

    expect(
      await screen.findByRole('link', {
        name: 'Does the allowance reset in January?, 1 unread message',
      }),
    ).toHaveAttribute('href', '/tickets/t-1');
    expect(screen.getByRole('link', { name: 'All requests' })).toHaveAttribute(
      'href',
      '/requests',
    );
    expect(
      await screen.findByRole('link', { name: 'Remote Work Policy.pdf' }),
    ).toHaveAttribute('href', '/knowledge/articles/d1');
    expect(screen.getByText('Oct 2, 2026')).toBeInTheDocument();
  });

  it('the first time, and with no documents yet', async () => {
    show({ requests: [], articles: [] });

    expect(
      await screen.findByText('Answers may be limited for now'),
    ).toBeInTheDocument();
    expect(screen.getByText('No articles yet.')).toBeInTheDocument();
    // With nothing to browse, nothing says "Browse articles".
    expect(screen.queryByRole('link', { name: 'Browse articles' })).toBeNull();
  });

  it('greets a first-time asker', async () => {
    show({ requests: [] });

    expect(
      await screen.findByRole('heading', {
        name: 'Your questions and requests will appear here',
      }),
    ).toBeInTheDocument();
  });

  it('for an agent: their latest questions, and their own lead', async () => {
    show({ codes: ['ticket.read.all'] });

    expect(
      await screen.findByRole('heading', { name: 'Your latest questions' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'All requests' })).toBeNull();
    expect(
      screen.getByText(
        'Answers come from Northwind’s documents. Your question becomes a ticket in Tickets, with you as the requester.',
      ),
    ).toBeInTheDocument();
  });

  it('opens with a question handed over from Knowledge', () => {
    handOffQuestion('Can I expense a standing desk?');
    show();

    expect(screen.getByRole('textbox', { name: 'Your question' })).toHaveValue(
      'Can I expense a standing desk?',
    );
  });
});
