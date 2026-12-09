import { connectionRefusedCodeOf } from './realtime.contract';

describe('connectionRefusedCodeOf', () => {
  it('knows a refusal code, and reads anything else as no code', () => {
    expect(connectionRefusedCodeOf('RATE_LIMITED')).toBe('RATE_LIMITED');
    expect(connectionRefusedCodeOf('NEW_SERVER_CODE')).toBeUndefined();
    expect(connectionRefusedCodeOf(42)).toBeUndefined();
  });
});
