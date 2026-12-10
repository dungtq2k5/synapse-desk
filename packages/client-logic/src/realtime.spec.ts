import { reconnectDelay } from './realtime';

describe('reconnectDelay', () => {
  it('doubles from 1 s, stops growing at 30 s, and jitters down by up to half', () => {
    expect(reconnectDelay(0, () => 0)).toBe(1_000);
    expect(reconnectDelay(4, () => 0)).toBe(16_000);
    expect(reconnectDelay(5, () => 0)).toBe(30_000);
    expect(reconnectDelay(9, () => 0)).toBe(30_000);
    expect(reconnectDelay(0, () => 1)).toBe(500);
  });
});
