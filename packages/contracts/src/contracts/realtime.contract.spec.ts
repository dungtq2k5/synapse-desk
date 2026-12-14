import {
  connectionRefusedCodeOf,
  deptRoom,
  orgRoom,
  ticketInternalRoom,
  ticketRoom,
  userRoom,
} from './realtime.contract';

describe('connectionRefusedCodeOf', () => {
  it('knows a refusal code, and reads anything else as no code', () => {
    expect(connectionRefusedCodeOf('RATE_LIMITED')).toBe('RATE_LIMITED');
    expect(connectionRefusedCodeOf('NEW_SERVER_CODE')).toBeUndefined();
    expect(connectionRefusedCodeOf(42)).toBeUndefined();
  });
});

describe('room names', () => {
  const builders = [
    userRoom,
    orgRoom,
    ticketRoom,
    ticketInternalRoom,
    deptRoom,
  ];

  it('gives each kind and each id its own room, the same one every time', () => {
    // One shared name would fan a tenant's events, or a ticket's internal
    // notes, out to everyone in it.
    const rooms = ['a', 'b'].flatMap((id) => builders.map((room) => room(id)));

    expect(new Set(rooms).size).toBe(builders.length * 2);
    for (const room of builders) expect(room('a')).toBe(room('a'));
  });

  it("keeps a ticket's internal notes out of the room its author joins", () => {
    expect(ticketInternalRoom('t1')).not.toBe(ticketRoom('t1'));
    expect(ticketInternalRoom('t1')).toContain('t1');
    expect(ticketRoom('t1')).toContain('t1');
  });
});
