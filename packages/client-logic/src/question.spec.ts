import {
  QUESTION_RETRY_DELAYS_MS,
  questionIds,
  sendQuestion,
  questionAlert,
  questionFailure,
} from './question';

/** An error as the API client throws it: an HTTP status, maybe Retry-After. */
const http = (status: number, retryAfterSeconds?: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status, retryAfterSeconds });

describe('sendQuestion', () => {
  const waited: number[] = [];
  const wait = (ms: number) => {
    waited.push(ms);
    return Promise.resolve();
  };
  beforeEach(() => (waited.length = 0));

  it('is sent on the first try, waiting for nothing', async () => {
    const send = jest.fn().mockResolvedValue({ id: 't1' });

    await expect(sendQuestion(send, wait)).resolves.toEqual({
      kind: 'sent',
      value: { id: 't1' },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(waited).toEqual([]);
  });

  it.each([
    ['a network error', new TypeError('Failed to fetch')],
    ['a 504', http(504)],
    ['a 503', http(503)],
    ['a 409 (still being sent)', http(409)],
  ])(
    'retries after %s, and the retry’s answer is the outcome',
    async (_, error) => {
      const send = jest
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce({ id: 't1' });

      await expect(sendQuestion(send, wait)).resolves.toEqual({
        kind: 'sent',
        value: { id: 't1' },
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(waited).toEqual([QUESTION_RETRY_DELAYS_MS[0]]);
    },
  );

  it('past the last retry it is pending, never failed: every delay waited once', async () => {
    const send = jest.fn().mockRejectedValue(http(409));

    await expect(sendQuestion(send, wait)).resolves.toEqual({
      kind: 'pending',
    });
    expect(send).toHaveBeenCalledTimes(QUESTION_RETRY_DELAYS_MS.length + 1);
    expect(waited).toEqual([...QUESTION_RETRY_DELAYS_MS]);
  });

  it('a 429 is busy, with its Retry-After, and not retried', async () => {
    const send = jest.fn().mockRejectedValue(http(429, 120));

    await expect(sendQuestion(send, wait)).resolves.toEqual({
      kind: 'busy',
      retryAfterSeconds: 120,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([400, 403, 404])(
    'any other refusal (%i) is failed, and not retried',
    async (status) => {
      const send = jest.fn().mockRejectedValue(http(status));

      await expect(sendQuestion(send, wait)).resolves.toEqual({
        kind: 'failed',
      });
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the retries within about 15 seconds', () => {
    const total = QUESTION_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(QUESTION_RETRY_DELAYS_MS).toHaveLength(3);
    expect(total).toBeLessThanOrEqual(15_000);
  });
});

describe('questionIds', () => {
  const counter = () => {
    let n = 0;
    return () => `id-${(n += 1)}`;
  };

  it('keeps one id while the text and files are the same, files in any order', () => {
    const ids = questionIds(counter());

    const first = ids.for('Does it reset?', ['a.png', 'b.png']);
    expect(ids.for(' Does it reset? ', ['b.png', 'a.png'])).toBe(first);
  });

  it('makes a new id once the text or the files change', () => {
    const ids = questionIds(counter());

    const first = ids.for('Does it reset?', ['a.png']);
    const edited = ids.for('Does it reset in January?', ['a.png']);
    const refiled = ids.for('Does it reset in January?', ['a.png', 'c.png']);

    expect(new Set([first, edited, refiled]).size).toBe(3);
  });
});

describe('questionFailure', () => {
  it.each([
    [{ kind: 'pending' }, { kind: 'pending' }],
    [{ kind: 'failed' }, { kind: 'failed' }],
    [
      { kind: 'busy', retryAfterSeconds: 90 },
      { kind: 'busy', minutes: 2 },
    ],
    [
      { kind: 'busy', retryAfterSeconds: null },
      { kind: 'busy', minutes: 1 },
    ],
    // Answered, but with nothing to open.
    [{ kind: 'sent', value: undefined }, { kind: 'failed' }],
  ] as const)('%j → %j', (outcome, failure) => {
    expect(questionFailure(outcome)).toEqual(failure);
  });
});

describe('questionAlert', () => {
  it.each([
    [
      'question',
      { kind: 'pending' },
      'Your question is still being sent',
      'It will appear in My requests, with its answer. There’s no need to ask it again.',
    ],
    [
      'ticket',
      { kind: 'pending' },
      'Your request is still being sent',
      'It will appear in My requests. There’s no need to send it again.',
    ],
    [
      'question',
      { kind: 'busy', minutes: 1 },
      'Too many questions',
      'You’ve asked several questions in a short time. Try again in 1 minute.',
    ],
    [
      'ticket',
      { kind: 'busy', minutes: 2 },
      'Too many new tickets',
      'You’ve created several tickets in a short time. Try again in 2 minutes.',
    ],
    [
      'question',
      { kind: 'failed' },
      'Couldn’t send your question',
      'Something went wrong on our side. Your question is still here; try again.',
    ],
    [
      'ticket',
      { kind: 'failed' },
      'Couldn’t create your ticket',
      'Something went wrong on our side. Your text and files are still here; try again.',
    ],
  ] as const)('a %s that is %j', (form, failure, title, sentence) => {
    const { afterLink, ...alert } = questionAlert(form, failure);
    expect(alert.title).toBe(title);
    expect(
      afterLink === undefined
        ? alert.text
        : `${alert.text}My requests${afterLink}`,
    ).toBe(sentence);
  });
});
