import { TICKET_STATUS_TRANSITIONS } from '@synapsedesk/contracts';
import { statusMoves, titleFrom, ticketNumberIn } from './tickets';

describe('titleFrom', () => {
  it.each([
    [
      'When does the allowance reset? I started in March.',
      'When does the allowance reset?',
    ],
    ['  Does   it\nreset in January  ', 'Does it reset in January'],
    ['A? Where is the form?', 'A? Where is the form?'],
    ['v1.2 is broken. Help', 'v1.2 is broken.'],
    ['Hi', null],
    ['   ', null],
  ])('%j → %j', (question, title) => {
    expect(titleFrom(question)).toBe(title);
  });

  it('cuts a long first sentence at the last word within 255', () => {
    const title = titleFrom(`${'word '.repeat(60)}end.`)!;
    expect(title.length).toBeLessThanOrEqual(255);
    expect(title.endsWith('word')).toBe(true);
    expect(titleFrom('x'.repeat(300))).toHaveLength(255);
  });

  it('keeps a three-character question as its title', () => {
    expect(titleFrom('Hi!')).toBe('Hi!');
  });

  it('keeps a question of exactly 255 characters whole', () => {
    const question = `${'word '.repeat(50)}abcde`;
    expect(question).toHaveLength(255);
    expect(titleFrom(question)).toBe(question);
  });

  it('cuts after a word that ends exactly at 255, not before it', () => {
    const words = `${'word '.repeat(50)}abcde`;
    expect(titleFrom(`${words} more words follow`)).toBe(words);
  });

  it('cuts a long sentence at the word boundary, never inside a word', () => {
    const question = `${'word '.repeat(50)}abcdefgh tail`;
    expect(titleFrom(question)).toBe(`${'word '.repeat(50).trim()}`);
  });
});

describe('statusMoves', () => {
  const moves = (from: Parameters<typeof statusMoves>[0]) =>
    statusMoves(from, TICKET_STATUS_TRANSITIONS).map(
      ({ item, route, permission }) => [item, route, permission],
    );

  it('from New: open through the status route, escalate through its own', () => {
    expect(moves('NEW')).toEqual([
      ['Mark as open…', 'status', 'ticket.update'],
      ['Escalate…', 'escalate', null],
    ]);
  });

  it('from Resolved: back to Open is a reopen; Close needs ticket.resolve', () => {
    expect(moves('RESOLVED')).toEqual([
      ['Close…', 'close', 'ticket.resolve'],
      ['Reopen…', 'reopen', 'ticket.update'],
    ]);
  });

  it('each target goes through its own route, needs its permission, and names the ticket', () => {
    const byTarget = new Map<string, ReturnType<typeof statusMoves>[number]>(
      Object.keys(TICKET_STATUS_TRANSITIONS).flatMap((from) =>
        statusMoves(
          from as keyof typeof TICKET_STATUS_TRANSITIONS,
          TICKET_STATUS_TRANSITIONS,
        ).map((move) => [`${from}→${move.to}`, move] as const),
      ),
    );
    const at = (key: string) => {
      const move = byTarget.get(key);
      if (!move) throw new Error(`no move ${key}`);
      return [move.route, move.permission, move.title(42).includes('#42')];
    };
    expect(at('OPEN→RESOLVED')).toEqual(['resolve', 'ticket.resolve', true]);
    expect(at('OPEN→CLOSED')).toEqual(['close', 'ticket.resolve', true]);
    expect(at('OPEN→ESCALATED')).toEqual(['escalate', null, true]);
    expect(at('OPEN→PENDING_AGENT')).toEqual(['status', 'ticket.update', true]);
    expect(at('NEW→OPEN')).toEqual(['status', 'ticket.update', true]);
    expect(at('RESOLVED→OPEN')).toEqual(['reopen', 'ticket.update', true]);
  });

  it('every status offers exactly the moves the server allows', () => {
    for (const [from, allowed] of Object.entries(TICKET_STATUS_TRANSITIONS)) {
      expect(
        statusMoves(
          from as keyof typeof TICKET_STATUS_TRANSITIONS,
          TICKET_STATUS_TRANSITIONS,
        ).map(({ to }) => to),
      ).toEqual(allowed);
    }
  });
});

describe('ticketNumberIn', () => {
  it.each([
    ['#1042', '1042'],
    [' 1042 ', '1042'],
    ['1042 printer', null],
    ['# 1042', null],
    ['1234567890', null],
    ['', null],
  ])('%j → %j', (search, number) => {
    expect(ticketNumberIn(search)).toBe(number);
  });
});
