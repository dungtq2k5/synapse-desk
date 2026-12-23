import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { QUESTION_RETRY_DELAYS_MS } from '@synapsedesk/client-logic';
import { UUID_V4_PATTERN } from '@synapsedesk/contracts';
import userEvent from '@testing-library/user-event';
import { sendFile } from '@/lib/upload';
import { fail, ok, stubApi, type Reply } from '@/test/api';
import { NewTicketForm } from './new-ticket-form';
import { signedUploadHeaders } from '@synapsedesk/testing/upload';

const push = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
jest.mock('@/lib/upload', () => ({ sendFile: jest.fn() }));
const upload = jest.mocked(sendFile);

const MAYA = { id: 'maya', fullName: 'Maya Chen', email: 'maya@acme.test' };
const PRIYA = { id: 'priya', fullName: 'Priya Shah', email: 'priya@acme.test' };

/** Answers each create in turn, the last one again after that. */
const inTurn = (...replies: Reply[]) => {
  let next = 0;
  return () => replies[Math.min(next++, replies.length - 1)];
};

function show(
  codes: string[],
  create = ok({ id: 't-9', ticketNumber: 1090, skippedAttachments: [] }, 201),
  confirm = ok({
    objectPath: 'organizations/o1/ticket-openings/maya/a.png',
    sizeBytes: 3,
    contentType: 'image/png',
  }),
) {
  const calls = stubApi({
    'GET /api/v1/users/me': ok({
      user: MAYA,
      permissionCodes: codes,
      departmentIds: [],
    }),
    'GET /api/v1/users': ok({
      items: [{ user: PRIYA, roleIds: [], roleNames: [], departmentIds: [] }],
      meta: {},
    }),
    'POST /api/v1/tickets': create,
    'POST /api/v1/tickets/attachments/upload-url': ok({
      uploadUrl: 'https://storage.test/put',
      uploadMethod: 'PUT',
      uploadHeaders: signedUploadHeaders('image/png', 3),
      objectPath: 'organizations/o1/ticket-openings/maya/pending/a.png',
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
      <NewTicketForm />
    </QueryClientProvider>,
  );
  return { calls, user: userEvent.setup() };
}

const fill = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.type(screen.getByLabelText('Title'), 'Laptop won’t charge');
  await user.type(screen.getByLabelText('Description'), 'Stuck at 3%.');
  await user.click(screen.getByRole('button', { name: 'Create ticket' }));
};
const created = (calls: ReturnType<typeof stubApi>) =>
  calls.find(
    ({ method, url }) => method === 'POST' && url === '/api/v1/tickets',
  )?.body;

afterEach(() => {
  push.mockReset();
  sessionStorage.clear();
});

describe('a new ticket', () => {
  it('as an agent, for themselves by default: no authorId is sent', async () => {
    const { calls, user } = show(['ticket.read.all', 'user.read']);
    expect(
      await screen.findByRole('button', { name: /Maya Chen \(you\)/ }),
    ).toBeInTheDocument();

    await fill(user);

    await waitFor(() => expect(push).toHaveBeenCalledWith('/tickets/t-9'));
    expect(created(calls)).toEqual({
      title: 'Laptop won’t charge',
      description: 'Stuck at 3%.',
      attachments: [],
      clientRequestId: expect.stringMatching(UUID_V4_PATTERN),
    });
  });

  it('as an agent, for someone else: their id goes as authorId', async () => {
    const { calls, user } = show(['ticket.read.all', 'user.read']);
    await user.click(
      await screen.findByRole('button', { name: /Maya Chen \(you\)/ }),
    );
    await user.click(await screen.findByRole('option', { name: /Priya Shah/ }));

    await fill(user);

    await waitFor(() =>
      expect(created(calls)).toMatchObject({ authorId: 'priya' }),
    );
  });

  it('an end user has no Requester', async () => {
    show([]);
    expect(
      await screen.findByText(
        'Tell us what you need. We’ll reply in the ticket.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Requester')).not.toBeInTheDocument();
  });

  it('**attaches a file, holds Create ticket while it uploads**, sends its path, and leaves what didn’t attach for the ticket', async () => {
    let finish = () => undefined as void;
    upload.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const { calls, user } = show(
      [],
      ok(
        { id: 't-9', ticketNumber: 1090, skippedAttachments: ['old.png'] },
        201,
      ),
    );
    expect(
      screen.getByRole('group', { name: 'Attachments (optional)' }),
    ).toBeInTheDocument();
    await user.upload(
      document.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File(['png'], 'dock.png', { type: 'image/png' }),
    );

    expect(await screen.findByText('dock.png')).toBeInTheDocument();
    // The presign's headers reach the upload unchanged: on a real bucket they
    // carry the signed size range.
    expect(upload).toHaveBeenCalledWith(
      expect.objectContaining({
        uploadHeaders: signedUploadHeaders('image/png', 3),
      }),
      expect.any(File),
      expect.any(Function),
    );
    expect(
      screen.getByText('Wait for your files to finish uploading.'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Create ticket' }),
    ).toBeDisabled();

    finish();
    await waitFor(() =>
      expect(
        screen.queryByText('Wait for your files to finish uploading.'),
      ).not.toBeInTheDocument(),
    );
    await fill(user);

    await waitFor(() => expect(push).toHaveBeenCalledWith('/tickets/t-9'));
    expect(created(calls)).toMatchObject({
      attachments: [
        {
          objectPath: 'organizations/o1/ticket-openings/maya/a.png',
          fileName: 'dock.png',
        },
      ],
    });
    expect(
      JSON.parse(sessionStorage.getItem('synapsedesk.opening-skipped')!),
    ).toEqual({ ticketId: 't-9', names: ['old.png'] });
  });

  it('says what is missing before sending anything', async () => {
    const { calls, user } = show([]);
    await user.click(
      await screen.findByRole('button', { name: 'Create ticket' }),
    );
    expect(
      screen.getByText('Enter a title of at least 3 characters.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Describe what you need.')).toBeInTheDocument();
    expect(created(calls)).toBeUndefined();
  });

  describe('a submission that gets no answer', () => {
    afterEach(() => jest.useRealTimers());

    /** Fills the form, then sends it with the clock under the row's hand. */
    const send = async (
      create: Reply | (() => Reply),
      codes: string[] = [],
    ) => {
      const shown = show(codes, create as Reply);
      await shown.user.type(
        await screen.findByLabelText('Title'),
        'Laptop won’t charge',
      );
      await shown.user.type(
        screen.getByLabelText('Description'),
        'Stuck at 3%.',
      );
      jest.useFakeTimers();
      fireEvent.click(screen.getByRole('button', { name: 'Create ticket' }));
      return shown;
    };
    const ids = (calls: ReturnType<typeof stubApi>) =>
      calls
        .filter(
          ({ method, url }) => method === 'POST' && url === '/api/v1/tickets',
        )
        .map(
          ({ body }) => (body as { clientRequestId: string }).clientRequestId,
        );
    const everyRetry = () =>
      act(() =>
        jest.advanceTimersByTimeAsync(
          QUESTION_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0),
        ),
      );

    it('is retried after a wait, with the same id, and opens the ticket', async () => {
      const { calls } = await send(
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
      expect(ids(calls)[0]).toMatch(UUID_V4_PATTERN);
    });

    it('still being sent past every retry: says so, points to My requests, and is no error', async () => {
      const { calls } = await send(
        fail(409, 'This question is still being sent!'),
      );
      await everyRetry();

      expect(
        await screen.findByText('Your request is still being sent'),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/There’s no need to send it again\./),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'My requests' })).toHaveAttribute(
        'href',
        '/requests',
      );
      expect(screen.queryByText('Couldn’t create your ticket')).toBeNull();
      expect(ids(calls)).toHaveLength(QUESTION_RETRY_DELAYS_MS.length + 1);
      expect(new Set(ids(calls)).size).toBe(1);
      expect(push).not.toHaveBeenCalled();
      // What was written stays, should the person need it.
      expect(screen.getByLabelText('Title')).toHaveValue('Laptop won’t charge');
    });

    it('for an agent it points to Tickets', async () => {
      await send(fail(503, 'Service unavailable!'), ['ticket.read.all']);
      await everyRetry();

      expect(
        await screen.findByText('Your request is still being sent'),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Tickets' })).toHaveAttribute(
        'href',
        '/tickets',
      );
    });

    it('sent again unchanged it keeps its id; edited, it is a new request with a new one', async () => {
      const { calls } = await send(fail(400, 'Bad request!'));
      await act(() => jest.advanceTimersByTimeAsync(0));
      jest.useRealTimers();
      const user = userEvent.setup();

      await user.click(screen.getByRole('button', { name: 'Create ticket' }));
      await waitFor(() => expect(ids(calls)).toHaveLength(2));
      // A trailing space is the same request: it is never sent.
      await user.type(screen.getByLabelText('Description'), ' ');
      await user.click(screen.getByRole('button', { name: 'Create ticket' }));
      await waitFor(() => expect(ids(calls)).toHaveLength(3));
      expect(new Set(ids(calls)).size).toBe(1);
      await user.type(screen.getByLabelText('Description'), 'Still.');
      await user.click(screen.getByRole('button', { name: 'Create ticket' }));
      await waitFor(() => expect(ids(calls)).toHaveLength(4));

      expect(ids(calls)[3]).not.toBe(ids(calls)[0]);
    });
  });

  it('a 429 says how long to wait, keeping what was written', async () => {
    const { user } = show(
      [],
      fail(429, 'Too many requests', { 'Retry-After': '300' }),
    );
    await screen.findByRole('button', { name: 'Create ticket' });
    await fill(user);

    expect(
      await screen.findByText(
        'You’ve created several tickets in a short time. Try again in 5 minutes.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('Laptop won’t charge');
  });
});
