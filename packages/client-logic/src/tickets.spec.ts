import { TICKET_STATUS_TRANSITIONS } from '@synapsedesk/contracts';
import { statusMoves, titleFrom } from './tickets';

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
