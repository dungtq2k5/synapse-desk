import { AnswerStatus } from '@synapsedesk/contracts';
import {
  EMPTY_LIVE_TICKET,
  liveTicket,
  skippedText,
  type LiveTicketAction,
} from './live-ticket';
import type { PendingSend } from './thread';

const AT = '2026-10-10T09:13:00.000Z';
const LATER = '2026-10-10T09:14:00.000Z';
const after = (...actions: LiveTicketAction[]) =>
  actions.reduce(liveTicket, EMPTY_LIVE_TICKET);

const send: PendingSend = {
  clientMessageId: 'c1',
  content: 'Where is it?',
  isInternalNote: false,
  createdAt: AT,
  state: 'sending',
};
const sent: LiveTicketAction = { type: 'sent', send };
const stored = (
  over: Partial<Extract<LiveTicketAction, { type: 'stored' }>> = {},
): LiveTicketAction => ({
  type: 'stored',
  clientMessageId: 'c1',
  messageId: 'm1',
  skippedAttachments: [],
  unstreamed: false,
  at: AT,
  ...over,
});
const token = (text: string, streamId = 's1'): LiveTicketAction => ({
  type: 'answer-token',
  streamId,
  token: text,
  at: AT,
});
const done = (
  over: Partial<Extract<LiveTicketAction, { type: 'answer-done' }>> = {},
): LiveTicketAction => ({
  type: 'answer-done',
  streamId: 's1',
  messageId: 'm9',
  status: AnswerStatus.DOC_ANSWER,
  at: AT,
  ...over,
});
const unread = (...fileNames: string[]): LiveTicketAction => ({
  type: 'answer-skipped-files',
  fileNames,
});

describe('a reply', () => {
  it('is on its way, not sent, on its way again, then stored', () => {
    const other: LiveTicketAction = {
      type: 'sent',
      send: { ...send, clientMessageId: 'c2' },
    };
    const failed = after(sent, other, {
      type: 'not-sent',
      clientMessageId: 'c1',
    });
    expect(failed.pending.map(({ state }) => state)).toEqual([
      'failed',
      'sending',
    ]);

    const onItsWay = liveTicket(failed, {
      type: 'retried',
      clientMessageId: 'c1',
    });
    expect(onItsWay.pending[0].state).toBe('sending');
    const again = liveTicket(onItsWay, stored());
    expect(again.pending[0]).toEqual({
      ...send,
      messageId: 'm1',
      unstreamed: false,
    });
  });

  it('keeps the files it couldn’t attach, by its message, and none when all went', () => {
    expect(
      after(sent, stored({ skippedAttachments: ['a.pdf'] })).skipped,
    ).toEqual({ m1: { by: 'send', names: ['a.pdf'] } });
    expect(after(sent, stored()).skipped).toEqual({});
  });

  it('starts an answer only when one streams here', () => {
    expect(after(sent, stored({ unstreamed: true })).answers).toEqual([]);
    expect(after(sent, stored({ streamId: 's1' })).answers).toEqual([
      {
        streamId: 's1',
        text: '',
        startedAt: AT,
        state: 'streaming',
        askedId: 'm1',
      },
    ]);
  });
});

describe('an answer', () => {
  it('grows by each token, and by none once it is done, stopped or failed', () => {
    expect(after(token('Five '), token('days.')).answers[0].text).toBe(
      'Five days.',
    );
    for (const [end, state] of [
      [done(), 'done'],
      [{ type: 'answer-stopped', streamId: 's1', at: AT }, 'stopped'],
      [{ type: 'answer-failed', streamId: 's1', at: AT }, 'failed'],
    ] as [LiveTicketAction, string][]) {
      const ended = after(token('Five'), end);
      expect(liveTicket(ended, token(' more'))).toBe(ended);
      expect(ended.answers[0]).toMatchObject({ text: 'Five', state });
    }
  });

  it('already streaming keeps its text when the ack names it late', () => {
    const { answers } = after(token('Five'), stored({ streamId: 's1' }));

    expect(answers).toMatchObject([{ text: 'Five', state: 'streaming' }]);
  });

  it('is done as its stored message, taking its unread files along', () => {
    const live = after(token('Hi'), unread('a.heic'), done());

    expect(live.answers[0]).toMatchObject({ state: 'done', messageId: 'm9' });
    expect(live.skipped.m9).toEqual({ by: 'assistant', names: ['a.heic'] });
    expect(live.notices).toEqual([]);
  });

  it('**cut off by a dropped connection is still on its way**', () => {
    const ask = stored({ streamId: 's1' });
    const live = after(sent, ask, token('Five'), {
      type: 'connection-lost',
      at: LATER,
    });

    expect(live.answers).toMatchObject([
      {
        state: 'interrupted',
        text: 'Five',
        askedId: 'm1',
        interruptedAt: LATER,
      },
    ]);
    // Nothing more can reach it.
    expect(liveTicket(live, token(' days.'))).toBe(live);
  });

  it('**cut off before the ack named its question knows it all the same**', () => {
    const early: LiveTicketAction = {
      type: 'answer-token',
      streamId: 's1',
      token: 'Five',
      askedId: 'm1',
      at: AT,
    };
    const live = after(sent, early, { type: 'connection-lost', at: LATER });

    expect(live.answers).toMatchObject([
      { state: 'interrupted', askedId: 'm1' },
    ]);
  });

  it('keeps the question the ack named when a token names none', () => {
    const live = after(sent, stored({ streamId: 's1' }), token('Five'));

    expect(live.answers[0].askedId).toBe('m1');
  });

  it('a dropped connection leaves alone what had ended, and replies that asked nothing', () => {
    const idle = after(sent, stored(), token('Five'), done());

    expect(liveTicket(idle, { type: 'connection-lost', at: LATER })).toBe(idle);
    const other: LiveTicketAction = {
      type: 'sent',
      send: { ...send, clientMessageId: 'c2', messageId: 'm2' },
    };
    const live = after(
      sent,
      other,
      stored({ streamId: 's1' }),
      done({ streamId: 's0' }),
      {
        type: 'connection-lost',
        at: LATER,
      },
    );
    expect(live.answers.map(({ state }) => state)).toEqual([
      'interrupted',
      'done',
    ]);
    expect(live.pending[1].unstreamed).toBeUndefined();
  });

  it('at the cap is no message, and a notice that the assistant is out', () => {
    const live = after(done({ messageId: null, status: AnswerStatus.AT_CAP }));

    expect(live.answers[0].messageId).toBeUndefined();
    expect(live.notices).toEqual([
      { kind: 'ai-unavailable', at: AT, id: 's1' },
    ]);
  });
});

describe('files the assistant won’t read', () => {
  it.each([
    ['done', done()],
    ['stopped', { type: 'answer-stopped', streamId: 's1', at: AT }],
    ['failed', { type: 'answer-failed', streamId: 's1', at: AT }],
  ] as [string, LiveTicketAction][])(
    '**named after an answer was %s, belong to the next one**',
    (_, end) => {
      const { skipped, skippedEarly } = after(
        token('First'),
        end,
        token('late'),
        unread('b.heic'),
        token('Second', 's2'),
      );

      expect(skipped).toEqual({ s2: { by: 'assistant', names: ['b.heic'] } });
      expect(skippedEarly).toBeNull();
    },
  );
});

describe('typing', () => {
  it('starts, ends when they stop, and expires for one who never says so', () => {
    const both = after(
      { type: 'typing', userId: 'ana', until: 100 },
      { type: 'typing', userId: 'ben', until: 200 },
    );
    expect(both.typing).toEqual({ ana: 100, ben: 200 });
    expect(
      liveTicket(both, { type: 'typing', userId: 'ben', until: null }).typing,
    ).toEqual({ ana: 100 });
    expect(
      liveTicket(both, { type: 'typing-expired', now: 100 }).typing,
    ).toEqual({ ben: 200 });
  });
});

describe('skippedText', () => {
  it.each([
    [
      { by: 'send', names: ['a.pdf'] },
      'We couldn’t attach a.pdf, so the answer doesn’t use it. You can attach it again below.',
    ],
    [
      { by: 'assistant', names: ['a.pdf', 'b.pdf'] },
      'The assistant couldn’t read a.pdf and b.pdf; the support team can still see them.',
    ],
  ] as const)('%j', ({ by, names }, text) => {
    expect(skippedText({ by, names: [...names] })).toBe(text);
  });
});
