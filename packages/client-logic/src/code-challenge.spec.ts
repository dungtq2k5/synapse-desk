import { ApiError } from '@synapsedesk/api-client';
import {
  checkAnswer,
  checkRefusal,
  isSpent,
  pendingChallenge,
  resendIn,
  sendRefusal,
} from './code-challenge';

const NOW = Date.parse('2026-10-17T12:00:00Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const status = (over: Record<string, unknown> = {}) => ({
  pending: true,
  target: 'm***a@acme.test',
  expiresAt: at(4 * 60_000 + 1),
  codeLength: 6,
  ...over,
});

describe('a code challenge', () => {
  it('takes the code still out, its minutes rounded up', () => {
    expect(pendingChallenge(status(), NOW)).toEqual({
      target: 'm***a@acme.test',
      expiresInMinutes: 5,
      codeLength: 6,
    });
    expect(
      pendingChallenge(status({ expiresAt: at(5 * 60_000) }), NOW)
        ?.expiresInMinutes,
    ).toBe(5);
  });

  it('says at least one minute for a code about to lapse', () => {
    expect(
      pendingChallenge(status({ expiresAt: at(-5_000) }), NOW)
        ?.expiresInMinutes,
    ).toBe(1);
  });

  it('has no code out without one pending, a target and an expiry', () => {
    expect(pendingChallenge(null, NOW)).toBeNull();
    expect(pendingChallenge(undefined, NOW)).toBeNull();
    expect(pendingChallenge(status({ pending: false }), NOW)).toBeNull();
    expect(pendingChallenge(status({ target: null }), NOW)).toBeNull();
    expect(pendingChallenge(status({ expiresAt: null }), NOW)).toBeNull();
  });

  it('waits the server’s time after a refused send, or a minute without one', () => {
    expect(sendRefusal(new ApiError(429, null, 30))).toEqual({
      kind: 'limited',
      seconds: 30,
    });
    expect(sendRefusal(new ApiError(429, null))).toEqual({
      kind: 'limited',
      seconds: 60,
    });
  });

  it('says why a send failed, in the error’s words or the connection’s', () => {
    expect(sendRefusal(new ApiError(503, { error: 'Email is down!' }))).toEqual(
      {
        kind: 'problem',
        problem: { kind: 'failed', message: 'Email is down!' },
      },
    );
    expect(sendRefusal('offline')).toEqual({
      kind: 'problem',
      problem: {
        kind: 'failed',
        message: 'Check your connection and try again.',
      },
    });
  });

  it('is right, or wrong with the tries left, none when the answer says nothing', () => {
    expect(checkAnswer({ verified: true, attemptsRemaining: 4 })).toBeNull();
    expect(checkAnswer({ verified: false, attemptsRemaining: 2 })).toEqual({
      kind: 'wrong',
      attemptsRemaining: 2,
    });
    expect(checkAnswer(undefined)).toEqual({
      kind: 'wrong',
      attemptsRemaining: 0,
    });
  });

  it.each([
    [new ApiError(429, null), { kind: 'out-of-attempts' }, true],
    [new ApiError(429, null, 45), { kind: 'paused', seconds: 45 }, false],
    [new ApiError(410, null), { kind: 'expired' }, true],
    [new ApiError(499, null), { kind: 'expired' }, true],
    [
      new ApiError(500, { error: 'Try later!' }),
      { kind: 'failed', message: 'Try later!' },
      false,
    ],
    [
      new TypeError('Failed to fetch'),
      { kind: 'failed', message: 'Check your connection and try again.' },
      false,
    ],
    [
      'offline',
      { kind: 'failed', message: 'Check your connection and try again.' },
      false,
    ],
  ])(
    'reads a refused check (%s) as %j, spent: %s',
    (failure, problem, spent) => {
      const read = checkRefusal(failure);

      expect(read).toEqual(problem);
      expect(isSpent(read)).toBe(spent);
    },
  );

  it('reads a status only off an error, not a plain object that carries one', () => {
    expect(checkRefusal({ status: 410, message: 'Gone' })).toEqual({
      kind: 'failed',
      message: 'Check your connection and try again.',
    });
  });

  it('is not spent with no problem, or a wrong code', () => {
    expect(isSpent(null)).toBe(false);
    expect(isSpent({ kind: 'wrong', attemptsRemaining: 1 })).toBe(false);
  });

  it('counts the wait to the next send, and none once it can', () => {
    expect(resendIn(NOW + 60_000, NOW)).toBe(60);
    expect(resendIn(NOW + 1, NOW)).toBe(0.001);
    expect(resendIn(NOW, NOW)).toBe(0);
    expect(resendIn(NOW - 1_000, NOW)).toBe(0);
  });
});
