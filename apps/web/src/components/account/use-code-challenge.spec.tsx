import { ApiError, type VerifyOtpResponseDto } from '@synapsedesk/api-client';
import { act, renderHook } from '@testing-library/react';
import { useCodeChallenge } from './use-code-challenge';

const NOW = new Date('2026-10-17T12:00:00Z');
const SENT = { target: 'm***@acme.test', expiresInMinutes: 10, codeLength: 6 };

const flush = () => act(() => Promise.resolve());

function setup({
  status = null,
  request = jest.fn(() => Promise.resolve(SENT)),
  verify = jest.fn(() =>
    Promise.resolve({
      verified: true,
      attemptsRemaining: 4,
      mustRequestNewCode: false,
    }),
  ),
}: Partial<Parameters<typeof useCodeChallenge>[0]> = {}) {
  const onVerified = jest.fn();
  const hook = renderHook(() =>
    useCodeChallenge({ status, request, verify, onVerified }),
  );
  return { ...hook, request, verify, onVerified };
}

describe('useCodeChallenge', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    document.body.innerHTML =
      '<div id="announcer-polite"></div><div id="announcer-assertive"></div>';
  });
  afterEach(() => jest.useRealTimers());

  const polite = () => document.getElementById('announcer-polite')!.textContent;

  it('picks up a code still out instead of sending another, its minutes rounded up', async () => {
    const { result, request } = setup({
      status: () =>
        Promise.resolve({
          pending: true,
          target: 'm***@acme.test',
          expiresAt: new Date(NOW.getTime() + 4 * 60_000 + 1).toISOString(),
          codeLength: 6,
          attemptsRemaining: 5,
        }),
    });
    await flush();

    expect(request).not.toHaveBeenCalled();
    expect(result.current.phase).toBe('ready');
    expect(result.current.challenge).toEqual({
      target: 'm***@acme.test',
      expiresInMinutes: 5,
      codeLength: 6,
    });
  });

  it.each([
    ['no status check', null],
    [
      'nothing pending',
      () =>
        Promise.resolve({
          pending: false,
          target: null,
          expiresAt: null,
          codeLength: 6,
          attemptsRemaining: 0,
        }),
    ],
    ['a failed status check', () => Promise.reject(new Error('down'))],
  ])(
    'sends a code with %s, and waits a minute before another',
    async (_, status) => {
      const { result, request } = setup({ status: status as never });
      await flush();

      expect(request).toHaveBeenCalledTimes(1);
      expect(result.current).toMatchObject({
        phase: 'ready',
        challenge: SENT,
        limited: null,
        problem: null,
        resendIn: 60,
      });
      act(() => jest.advanceTimersByTime(50));
      expect(polite()).toBe('Code sent.');
    },
  );

  it('counts the wait down, and says when another code can be sent', async () => {
    const { result } = setup();
    await flush();

    act(() => jest.advanceTimersByTime(59_000));
    expect(result.current.resendIn).toBe(1);
    act(() => jest.advanceTimersByTime(1_000));
    expect(result.current.resendIn).toBe(0);
    act(() => jest.advanceTimersByTime(50));
    expect(polite()).toBe('You can resend the code now.');
  });

  it('waits the server’s time after a 429 before the next send', async () => {
    const limited = setup({
      request: jest.fn(() => Promise.reject(new ApiError(429, null, 30))),
    });
    await flush();
    expect(limited.result.current).toMatchObject({
      limited: { seconds: 30 },
      resendIn: 30,
      problem: null,
    });
  });

  it('shows why a send failed', async () => {
    const worded = setup({
      request: jest.fn(() =>
        Promise.reject(new ApiError(503, { error: 'Email is down!' })),
      ),
    });
    await flush();
    expect(worded.result.current.problem).toEqual({
      kind: 'failed',
      message: 'Email is down!',
    });
  });

  it('is verified on a right code, and tells its caller', async () => {
    const { result, verify, onVerified } = setup();
    await flush();

    await act(() => result.current.check('123456'));

    expect(verify).toHaveBeenCalledWith('123456');
    expect(result.current.phase).toBe('verified');
    expect(onVerified).toHaveBeenCalledTimes(1);
  });

  it('says how many tries are left on a wrong code, and clears it', async () => {
    const { result } = setup({
      verify: jest.fn(() =>
        Promise.resolve({
          verified: false,
          attemptsRemaining: 2,
          mustRequestNewCode: false,
        }),
      ),
    });
    await flush();
    act(() => result.current.setCode('111111'));

    await act(() => result.current.check('111111'));

    expect(result.current).toMatchObject({
      phase: 'ready',
      code: '',
      problem: { kind: 'wrong', attemptsRemaining: 2 },
      spent: false,
    });
  });

  it.each([
    [new ApiError(429, null), { kind: 'out-of-attempts' }, true],
    [
      new ApiError(500, { error: 'Try later!' }),
      { kind: 'failed', message: 'Try later!' },
      false,
    ],
  ])(
    'reads a refused check (%s) as %j, spent: %s',
    async (failure, problem, spent) => {
      const { result } = setup({
        verify: jest.fn().mockRejectedValue(failure),
      });
      await flush();

      await act(() => result.current.check('111111'));

      expect(result.current).toMatchObject({ phase: 'ready', problem, spent });
    },
  );

  it('checks one code at a time', async () => {
    let answer: (value: VerifyOtpResponseDto) => void = () => undefined;
    const verify = jest.fn(
      () => new Promise<VerifyOtpResponseDto>((resolve) => (answer = resolve)),
    );
    const { result } = setup({ verify });
    await flush();

    let first!: Promise<void>;
    act(() => {
      first = result.current.check('111111');
    });
    expect(result.current.phase).toBe('verifying');
    await act(() => result.current.check('222222'));
    expect(verify).toHaveBeenCalledTimes(1);

    await act(async () => {
      answer({
        verified: true,
        attemptsRemaining: 4,
        mustRequestNewCode: false,
      });
      await first;
    });
    expect(result.current.phase).toBe('verified');
  });
});
