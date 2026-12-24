import {
  INTERRUPTED_ANSWER_MS,
  SOCKET_PING_INTERVAL_MS,
  SOCKET_PING_TIMEOUT_MS,
  UNWATCHED_ANSWER_MS,
} from '@synapsedesk/contracts';
import type {
  MessageResponseDto,
  TicketResponseDto,
  TicketStatusChangeResponseDto,
} from '@synapsedesk/api-client';
import { ANSWER_REFETCH_MS, OPENING_ANSWER_MS } from './realtime';
import {
  answerComing,
  awaitsAnswer,
  settleAnswers,
  type LiveAnswer,
  buildThread,
  lastNonAnswerId,
  readUntilAnswered,
  type Entry,
  type PendingSend,
  editWindow,
  noticeText,
} from './thread';

const ticket = {
  id: 't1',
  authorId: 'priya',
  createdAt: '2026-10-10T09:12:00Z',
} as TicketResponseDto;

const message = (over: Partial<MessageResponseDto>): MessageResponseDto =>
  ({
    id: 'm',
    senderId: 'priya',
    isAiGenerated: false,
    isInternalNote: false,
    answerStatus: null,
    clientMessageId: null,
    createdAt: '2026-10-10T09:13:00Z',
    ...over,
  }) as MessageResponseDto;

const kinds = (entries: Entry[]) =>
  entries.map((entry) => `${entry.kind}:${entry.mine ? 'right' : 'left'}`);

describe('awaitsAnswer', () => {
  const AT = Date.parse('2026-10-10T09:13:00Z');
  const send: PendingSend = {
    clientMessageId: 'c1',
    content: 'Where is it?',
    isInternalNote: false,
    createdAt: new Date(AT).toISOString(),
    state: 'sending',
    messageId: 'asked',
    unstreamed: true,
  };
  const asked = message({ id: 'asked' });
  const answer = (createdAt: string) =>
    message({ id: 'ai', senderId: null, isAiGenerated: true, createdAt });
  const waiting = { send, status: 'OPEN', messages: [asked], now: AT + 5_000 };

  it.each([
    ['its reply is stored and no answer is', {}, true],
    ['the thread hasn’t its reply yet', { messages: [] }, true],
    [
      'the only answer is an earlier one',
      { messages: [answer('2026-10-10T09:12:30Z'), asked] },
      true,
    ],
    [
      'an answer came after it',
      { messages: [asked, answer('2026-10-10T09:13:04Z')] },
      false,
    ],
    ['the ticket went to a person', { status: 'ESCALATED' }, false],
    ['the wait is over', { now: AT + OPENING_ANSWER_MS }, false],
    ['its answer streams', { send: { ...send, unstreamed: false } }, false],
    ['it isn’t sent', { send: { ...send, messageId: undefined } }, false],
  ] as [string, Partial<typeof waiting>, boolean][])(
    'when %s',
    (_, over, expected) => {
      expect(
        awaitsAnswer({ ...waiting, ...over } as Parameters<
          typeof awaitsAnswer
        >[0]),
      ).toBe(expected);
    },
  );
});

describe('readUntilAnswered', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('**reads while it waits, and once more when the wait has ended**', () => {
    let waiting = true;
    const read = jest.fn();
    readUntilAnswered(() => waiting, read);
    expect(read).not.toHaveBeenCalled();

    jest.advanceTimersByTime(ANSWER_REFETCH_MS * 2);
    expect(read).toHaveBeenCalledTimes(2);

    waiting = false;
    jest.advanceTimersByTime(ANSWER_REFETCH_MS * 5);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('reads nothing when nothing waits, or once stopped', () => {
    const read = jest.fn();
    readUntilAnswered(() => false, read)();
    readUntilAnswered(() => true, read)();

    jest.advanceTimersByTime(ANSWER_REFETCH_MS * 2);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('an interrupted answer', () => {
  const answer = (over: Partial<LiveAnswer> = {}): LiveAnswer => ({
    streamId: 's1',
    text: 'Half',
    startedAt: '2026-10-10T09:13:00Z',
    state: 'interrupted',
    interruptedAt: '2026-10-10T09:13:10Z',
    ...over,
  });

  it('is on its way, as a streaming one is; one that ended is not', () => {
    expect(answerComing([answer()])).toBe(true);
    expect(answerComing([answer({ state: 'streaming' })])).toBe(true);
    expect(answerComing([answer({ state: 'failed' })])).toBe(false);
  });

  const DROPPED = Date.parse('2026-10-10T09:13:10Z');
  const settled = (readAt: number, over: Partial<LiveAnswer> = {}) =>
    settleAnswers({ answers: [answer(over)], messages: [], readAt })[0].state;

  it('**has failed once a read after its wait is without it**, however late that read is', () => {
    expect(settled(DROPPED + INTERRUPTED_ANSWER_MS - 1)).toBe('interrupted');
    expect(settled(DROPPED + INTERRUPTED_ANSWER_MS)).toBe('failed');
    // Offline past the wait: the last read is from before it was over.
    expect(settled(DROPPED - 1)).toBe('interrupted');
  });

  it('no other answer fails by waiting', () => {
    expect(settled(Infinity, { state: 'streaming' })).toBe('streaming');
    expect(settled(Infinity, { state: 'stopped' })).toBe('stopped');
  });

  it('**gives way to the message stored since**, the wait over or not', () => {
    const messages = [
      message({ id: 'asked', createdAt: '2026-10-10T09:13:00Z' }),
      message({
        id: 'ai',
        senderId: null,
        isAiGenerated: true,
        createdAt: '2026-10-10T09:13:05Z',
      }),
    ];
    expect(
      settleAnswers({
        answers: [answer({ askedId: 'asked' })],
        messages,
        readAt: Infinity,
      }),
    ).toEqual([]);
  });

  it('**the server has given up on it by then**, a connection that died in silence too', () => {
    expect(INTERRUPTED_ANSWER_MS).toBeGreaterThan(
      SOCKET_PING_INTERVAL_MS + SOCKET_PING_TIMEOUT_MS + UNWATCHED_ANSWER_MS,
    );
  });
});

describe('buildThread', () => {
  const base = {
    ticket,
    history: [] as TicketStatusChangeResponseDto[],
    pending: [],
    answers: [],
    notices: [],
  };

  it("puts the description first, and each entry on its author's side", () => {
    const messages = [
      message({
        id: 'ai',
        senderId: null,
        isAiGenerated: true,
        createdAt: '2026-10-10T09:12:30Z',
      }),
      message({
        id: 'agent',
        senderId: 'maya',
        createdAt: '2026-10-10T09:20:00Z',
      }),
      message({
        id: 'again',
        senderId: 'priya',
        createdAt: '2026-10-10T09:14:00Z',
      }),
    ];

    expect(
      kinds(buildThread({ ...base, messages, viewerId: 'priya' })),
    ).toEqual([
      'description:right',
      'message:left',
      'message:right',
      'message:left',
    ]);
    // The agent's view of the same thread: the requester is on the left.
    expect(kinds(buildThread({ ...base, messages, viewerId: 'maya' }))).toEqual(
      ['description:left', 'message:left', 'message:left', 'message:right'],
    );
  });

  it('shows an escalation from the history as a notice, in time order', () => {
    const entries = buildThread({
      ...base,
      viewerId: 'priya',
      messages: [message({ id: 'late', createdAt: '2026-10-10T09:30:00Z' })],
      history: [
        { id: 'h1', toStatus: 'OPEN', changedAt: '2026-10-10T09:13:00Z' },
        {
          id: 'h2',
          toStatus: 'ESCALATED',
          changedAt: '2026-10-10T09:15:00Z',
          noticeId: null,
        },
      ] as TicketStatusChangeResponseDto[],
    });
    expect(entries.map((entry) => entry.id)).toEqual([
      'description:t1',
      'notice:h2',
      'late',
    ]);
  });

  it('**a hand-over is told once, by its notice**, which is marked as one; an answer isn’t', () => {
    const thread = (messages: MessageResponseDto[]) =>
      buildThread({
        ...base,
        viewerId: 'priya',
        messages,
        history: [
          {
            id: 'h1',
            toStatus: 'ESCALATED',
            // What a requester gets: they may not read it.
            reason: null,
            changedAt: '2026-10-10T09:15:00Z',
            noticeId: 'told',
          },
        ] as TicketStatusChangeResponseDto[],
      });
    const ai = (id: string) =>
      message({ id, senderId: null, isAiGenerated: true });

    expect(
      thread([ai('answer'), ai('told')]).map((entry) => [
        entry.id,
        entry.kind === 'message' && entry.isNotice,
      ]),
    ).toEqual([
      ['description:t1', false],
      ['answer', false],
      ['told', true],
    ]);
    // Its notice not read yet: the line says it meanwhile.
    expect(thread([ai('answer')]).map((entry) => entry.id)).toEqual([
      'description:t1',
      'answer',
      'notice:h1',
    ]);
  });

  it('an escalation at the AI budget cap says first that the assistant wasn’t there', () => {
    const entries = buildThread({
      ...base,
      viewerId: 'priya',
      messages: [],
      history: [
        {
          id: 'h1',
          toStatus: 'ESCALATED',
          reason:
            'Escalated automatically: the workspace is at its AI budget cap',
          changedAt: '2026-10-10T09:12:05Z',
        },
      ] as TicketStatusChangeResponseDto[],
    });
    expect(entries.map((entry) => entry.id)).toEqual([
      'description:t1',
      'notice:cap:h1',
      'notice:h1',
    ]);
  });

  it('**an answer comes after the question it names**, by a device whose clock is behind', () => {
    const asked = message({ id: 'asked', createdAt: '2026-10-10T09:14:00Z' });
    const order = (over: Partial<LiveAnswer>, messages = [asked]) =>
      buildThread({
        ...base,
        viewerId: 'priya',
        messages,
        answers: [
          {
            streamId: 's1',
            text: 'Half',
            startedAt: '2026-10-10T09:13:59Z',
            state: 'streaming',
            askedId: 'asked',
            ...over,
          },
        ],
      }).map((entry) => entry.id);

    expect(order({})).toEqual(['description:t1', 'asked', 'answer:s1']);
    // What was said since stays after both.
    expect(
      order({}, [
        asked,
        message({ id: 'since', createdAt: '2026-10-10T09:14:01Z' }),
      ]),
    ).toEqual(['description:t1', 'asked', 'answer:s1', 'since']);
    // The question not read yet, or no question named: by its own time.
    expect(order({ askedId: 'unread' })).toEqual([
      'description:t1',
      'answer:s1',
      'asked',
    ]);
  });

  it('**a reply stored without its acknowledgment shows once**, sent or failed', () => {
    const pending: PendingSend = {
      clientMessageId: 'c1',
      content: 'hi',
      isInternalNote: false,
      createdAt: '2026-10-10T09:13:00Z',
      state: 'failed',
    };
    const shown = (messages: MessageResponseDto[], send = pending) =>
      buildThread({
        ...base,
        viewerId: 'priya',
        messages,
        pending: [send],
      }).map((entry) => entry.id);

    const stored = message({ id: 'stored', clientMessageId: 'c1' });
    expect(shown([stored])).toEqual(['description:t1', 'stored']);
    expect(shown([stored], { ...pending, state: 'sending' })).toEqual([
      'description:t1',
      'stored',
    ]);
    const another = message({ id: 'other', clientMessageId: null });
    expect(shown([another])).toContain('pending:c1');
  });

  it('a pending reply and a finished answer give way to their stored message', () => {
    const pending = [
      {
        clientMessageId: 'c1',
        content: 'hi',
        isInternalNote: false,
        createdAt: '2026-10-10T09:13:00Z',
        state: 'sending' as const,
        messageId: 'stored',
      },
      {
        clientMessageId: 'c2',
        content: 'lost',
        isInternalNote: false,
        createdAt: '2026-10-10T09:14:00Z',
        state: 'failed' as const,
      },
    ];
    const answers = [
      {
        streamId: 's1',
        text: 'All',
        startedAt: '2026-10-10T09:13:01Z',
        state: 'done' as const,
        messageId: 'answer',
      },
      {
        streamId: 's2',
        text: 'Half',
        startedAt: '2026-10-10T09:15:00Z',
        state: 'stopped' as const,
      },
      // AT_CAP: done with no message; its notices take its place.
      {
        streamId: 's3',
        text: '',
        startedAt: '2026-10-10T09:16:00Z',
        state: 'done' as const,
      },
    ];

    const before = buildThread({
      ...base,
      viewerId: 'priya',
      messages: [],
      pending,
      answers,
    });
    expect(before.map((entry) => entry.id)).toEqual([
      'description:t1',
      'pending:c1',
      'answer:s1',
      'pending:c2',
      'answer:s2',
    ]);

    const after = buildThread({
      ...base,
      viewerId: 'priya',
      pending,
      answers,
      messages: [
        message({ id: 'stored', createdAt: '2026-10-10T09:13:00Z' }),
        message({
          id: 'answer',
          senderId: null,
          isAiGenerated: true,
          createdAt: '2026-10-10T09:13:05Z',
        }),
      ],
    });
    expect(after.map((entry) => entry.id)).toEqual([
      'description:t1',
      'stored',
      'answer',
      'pending:c2',
      'answer:s2',
    ]);
  });

  describe.each(['interrupted', 'failed'] as const)(
    'an answer %s here',
    (state) => {
      it.each([
        ['stored since', '2026-10-10T09:13:05Z', ['asked', 'ai']],
        [
          'an earlier question’s',
          '2026-10-10T09:12:00Z',
          ['ai', 'asked', 'answer:s1'],
        ],
      ])('**gives way to one %s**', (_what, at, ids) => {
        const entries = buildThread({
          ...base,
          viewerId: 'priya',
          pending: [],
          answers: [
            {
              streamId: 's1',
              text: 'Half',
              startedAt: '2026-10-10T09:13:01Z',
              state,
              askedId: 'asked',
            },
          ],
          messages: [
            message({ id: 'asked', createdAt: '2026-10-10T09:13:00Z' }),
            message({
              id: 'ai',
              senderId: null,
              isAiGenerated: true,
              createdAt: at,
            }),
          ],
        });
        expect(entries.map((entry) => entry.id)).toEqual([
          'description:t1',
          ...ids,
        ]);
      });
    },
  );
});

describe('buildThread entries', () => {
  const base = {
    ticket,
    messages: [] as MessageResponseDto[],
    history: [] as TicketStatusChangeResponseDto[],
    pending: [],
    answers: [],
    notices: [],
    viewerId: 'priya',
  };
  const at = '2026-10-10T09:12:05Z';

  it('a cap escalation shows an AI-unavailable notice, then the escalation, both on the left', () => {
    const entries = buildThread({
      ...base,
      history: [
        {
          id: 'h1',
          toStatus: 'ESCALATED',
          reason:
            'Escalated automatically: the workspace is at its AI budget cap',
          changedAt: at,
        },
      ] as TicketStatusChangeResponseDto[],
    });
    expect(entries.slice(1)).toEqual([
      {
        kind: 'notice',
        id: 'notice:cap:h1',
        at,
        mine: false,
        notice: { kind: 'ai-unavailable', at, id: 'cap:h1' },
      },
      {
        kind: 'notice',
        id: 'notice:h1',
        at,
        mine: false,
        notice: { kind: 'escalated', at, id: 'h1' },
      },
    ]);
  });

  it('a live notice joins the thread on the left, in time order', () => {
    const notice = {
      kind: 'ai-unavailable' as const,
      id: 'n1',
      at: '2026-10-10T09:14:00Z',
    };
    const entries = buildThread({
      ...base,
      notices: [notice],
      messages: [message({ id: 'later', createdAt: '2026-10-10T09:15:00Z' })],
    });
    expect(entries.map((entry) => entry.id)).toEqual([
      'description:t1',
      'notice:n1',
      'later',
    ]);
    expect(entries[1]).toEqual({
      kind: 'notice',
      id: 'notice:n1',
      at: notice.at,
      mine: false,
      notice,
    });
  });

  it("a reply being sent is on the sender's side, a live answer on the other", () => {
    const entries = buildThread({
      ...base,
      pending: [
        {
          clientMessageId: 'c1',
          content: 'hi',
          isInternalNote: false,
          createdAt: '2026-10-10T09:13:00Z',
          state: 'sending' as const,
        },
      ],
      answers: [
        {
          streamId: 's1',
          text: 'Half',
          startedAt: '2026-10-10T09:14:00Z',
          state: 'streaming' as const,
        },
      ],
    });
    expect(kinds(entries)).toEqual([
      'description:right',
      'pending:right',
      'answer:left',
    ]);
  });

  it('entries at the same instant keep their order: description, message, reply, answer', () => {
    const same = ticket.createdAt;
    const entries = buildThread({
      ...base,
      messages: [message({ id: 'm1', createdAt: same })],
      pending: [
        {
          clientMessageId: 'c1',
          content: 'hi',
          isInternalNote: false,
          createdAt: same,
          state: 'failed' as const,
        },
      ],
      answers: [
        {
          streamId: 's1',
          text: '',
          startedAt: same,
          state: 'streaming' as const,
        },
      ],
    });
    expect(entries.map((entry) => entry.id)).toEqual([
      'description:t1',
      'm1',
      'pending:c1',
      'answer:s1',
    ]);
  });
});

describe('lastNonAnswerId', () => {
  it('finds the latest non-answer: a refusal, a miss, or a stream that failed or stopped', () => {
    const entries = buildThread({
      ticket,
      viewerId: 'priya',
      history: [],
      pending: [],
      notices: [],
      answers: [],
      messages: [
        message({
          id: 'miss',
          senderId: null,
          isAiGenerated: true,
          answerStatus: 'DOC_MISSING',
          createdAt: '2026-10-10T09:13:00Z',
        }),
        message({
          id: 'ok',
          senderId: null,
          isAiGenerated: true,
          answerStatus: 'DOC_ANSWER',
          createdAt: '2026-10-10T09:14:00Z',
        }),
      ],
    });
    expect(lastNonAnswerId(entries)).toBe('miss');
    expect(lastNonAnswerId(entries.slice(0, 1))).toBeNull();
  });

  it('a refusal, and a live answer that failed or stopped, carry the hand-over; one still streaming does not', () => {
    const ai = (id: string, answerStatus: MessageResponseDto['answerStatus']) =>
      message({ id, senderId: null, isAiGenerated: true, answerStatus });
    const live = (
      streamId: string,
      state: 'streaming' | 'failed' | 'stopped',
    ) => ({
      streamId,
      text: '',
      startedAt: '2026-10-10T09:20:00Z',
      state,
    });
    const thread = (
      messages: MessageResponseDto[],
      answers: ReturnType<typeof live>[] = [],
    ) =>
      buildThread({
        ticket,
        viewerId: 'priya',
        history: [],
        pending: [],
        notices: [],
        messages,
        answers,
      });

    expect(lastNonAnswerId(thread([ai('refused', 'REFUSED')]))).toBe('refused');
    expect(lastNonAnswerId(thread([], [live('s1', 'failed')]))).toBe(
      'answer:s1',
    );
    expect(lastNonAnswerId(thread([], [live('s2', 'stopped')]))).toBe(
      'answer:s2',
    );
    expect(lastNonAnswerId(thread([], [live('s3', 'streaming')]))).toBeNull();
    expect(
      lastNonAnswerId(
        thread([message({ id: 'person', answerStatus: 'REFUSED' })]),
      ),
    ).toBeNull();
  });
});

describe('noticeText', () => {
  it.each([
    ['escalated', 'agent', 'Escalated to the support team.'],
    [
      'escalated',
      'requester',
      'Escalated to the support team. A person will reply here.',
    ],
    [
      'ai-unavailable',
      'agent',
      'The assistant wasn’t available: the AI limit is reached.',
    ],
    [
      'ai-unavailable',
      'requester-escalated',
      'The assistant isn’t available right now.',
    ],
  ] as const)('%s, to the %s', (kind, perspective, words) => {
    expect(noticeText(kind, perspective)).toBe(words);
  });
});

describe('editWindow', () => {
  it.each([
    ['2026-10-10T09:15:00Z', '15 minutes'],
    ['2026-10-10T09:01:00Z', '1 minute'],
  ])('until %s is %s', (editableUntil, words) => {
    expect(
      editWindow({ createdAt: '2026-10-10T09:00:00Z', editableUntil }),
    ).toBe(words);
  });
});
