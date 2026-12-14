import { ApiError, type VerifyOtpResponseDto } from '@synapsedesk/api-client';
import { act, renderHook } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { useCodeChallenge } from './use-code-challenge';

const NOW = new Date('2026-10-17T12:00:00Z');
const SENT = { target: 'm***@acme.test', expiresInMinutes: 10, codeLength: 6 };

const flush = () => act(() => Promise.resolve());

async function setup({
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
  const hook = await renderHook(() =>
    useCodeChallenge({ status, request, verify, onVerified }),
  );
  return { ...hook, request, verify, onVerified };
}

/** What the hook said aloud, in order. */
const announced = () =>
  jest
    .mocked(AccessibilityInfo.announceForAccessibility)
    .mock.calls.map(([text]) => text);

// The hook's own flow: when it sends, what it holds, what it says and when.
// What each answer and refusal means is client-logic's (code-challenge.spec).
describe('useCodeChallenge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers({ now: NOW });
    jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('is loading until it knows, then picks up a code still out instead of sending another', async () => {
    let answer!: (value: unknown) => void;
    const { result, request } = await setup({
      status: () => new Promise((done) => (answer = done)) as never,
    });
    expect(result.current.phase).toBe('loading');

    await act(() => {
      answer({
        pending: true,
        target: 'm***@acme.test',
        expiresAt: new Date(NOW.getTime() + 4 * 60_000 + 1).toISOString(),
        codeLength: 6,
        attemptsRemaining: 5,
      });
    });
    await flush();

    expect(request).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      phase: 'ready',
      challenge: { target: 'm***@acme.test', expiresInMinutes: 5 },
      resendIn: 0,
    });
    expect(announced()).toEqual([]);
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
    'sends a code with %s, says so, and waits a minute before another',
    async (_, status) => {
      const { result, request } = await setup({ status: status as never });
      await flush();

      expect(request).toHaveBeenCalledTimes(1);
      expect(result.current).toMatchObject({
        phase: 'ready',
        challenge: SENT,
        code: '',
        limited: null,
        problem: null,
        resendIn: 60,
      });
      expect(announced()).toEqual(['Code sent.']);
    },
  );

  it('opens once, though its caller hands it new functions each render', async () => {
    const first = jest.fn(() => Promise.resolve(SENT));
    const verify = jest.fn();
    const hook = await renderHook(
      ({ request }: { request: () => Promise<typeof SENT> }) =>
        useCodeChallenge({ status: null, request, verify }),
      { initialProps: { request: first } },
    );
    await flush();
    const second = jest.fn(() => Promise.resolve(SENT));
    await hook.rerender({ request: second });
    await flush();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('is sending while the request is out, the code cleared', async () => {
    let sent!: (value: unknown) => void;
    const request = jest
      .fn()
      .mockResolvedValueOnce(SENT)
      .mockReturnValueOnce(new Promise((done) => (sent = done)));
    const { result } = await setup({ request });
    await flush();
    await act(() => result.current.setCode('12'));

    let again!: Promise<void>;
    await act(() => {
      again = result.current.send();
    });
    expect(result.current).toMatchObject({ phase: 'sending', code: '' });

    await act(async () => {
      sent({ ...SENT, target: 'n***@acme.test' });
      await again;
    });
    expect(result.current).toMatchObject({
      phase: 'ready',
      challenge: { target: 'n***@acme.test' },
    });
  });

  it('counts the wait down, and says once when another code can be sent', async () => {
    const { result } = await setup();
    await flush();

    await act(() => jest.advanceTimersByTime(59_000));
    expect(result.current.resendIn).toBe(1);
    await act(() => jest.advanceTimersByTime(1_000));
    expect(result.current.resendIn).toBe(0);
    await act(() => jest.advanceTimersByTime(5_000));
    expect(announced()).toEqual(['Code sent.', 'You can resend the code now.']);
  });

  it('waits the server’s time after a 429, keeping the code, and clears the limit on the next send', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce(SENT)
      .mockRejectedValueOnce(new ApiError(429, null, 30))
      .mockResolvedValueOnce(SENT);
    const { result } = await setup({ request });
    await flush();

    await act(() => result.current.send());
    expect(result.current).toMatchObject({
      challenge: SENT,
      limited: { seconds: 30 },
      resendIn: 30,
      problem: null,
    });
    expect(announced()).toEqual(['Code sent.']);

    await act(() => result.current.send());
    expect(result.current).toMatchObject({ limited: null, resendIn: 60 });
  });

  it('shows why a send failed, and clears it on the next', async () => {
    const request = jest
      .fn()
      .mockRejectedValueOnce(new ApiError(503, { error: 'Email is down!' }))
      .mockResolvedValueOnce(SENT);
    const { result } = await setup({ request });
    await flush();
    expect(result.current).toMatchObject({
      phase: 'ready',
      problem: { kind: 'failed', message: 'Email is down!' },
      resendIn: 0,
    });

    await act(() => result.current.send());
    expect(result.current.problem).toBeNull();
  });

  it('is verified on a right code, and tells its caller', async () => {
    const { result, verify, onVerified } = await setup();
    await flush();

    await act(() => result.current.check('123456'));

    expect(verify).toHaveBeenCalledWith('123456');
    expect(result.current.phase).toBe('verified');
    expect(onVerified).toHaveBeenCalledTimes(1);
  });

  it('holds a wrong code’s problem, clearing the code for the next try and the problem on it', async () => {
    const verify = jest
      .fn()
      .mockResolvedValueOnce({
        verified: false,
        attemptsRemaining: 2,
        mustRequestNewCode: false,
      })
      .mockReturnValueOnce(new Promise(() => {}));
    const { result } = await setup({ verify });
    await flush();
    await act(() => result.current.setCode('111111'));

    await act(() => result.current.check('111111'));
    expect(result.current).toMatchObject({
      phase: 'ready',
      code: '',
      problem: { kind: 'wrong', attemptsRemaining: 2 },
      spent: false,
    });

    await act(() => {
      void result.current.check('222222');
    });
    expect(result.current).toMatchObject({ phase: 'verifying', problem: null });
  });

  it('holds a refused check’s problem, the code kept, spent when it is', async () => {
    const { result } = await setup({
      verify: jest.fn().mockRejectedValue(new ApiError(429, null)),
    });
    await flush();
    await act(() => result.current.setCode('111111'));

    await act(() => result.current.check('111111'));

    expect(result.current).toMatchObject({
      phase: 'ready',
      code: '111111',
      problem: { kind: 'out-of-attempts' },
      spent: true,
    });
  });

  it('checks one code at a time', async () => {
    let answer: (value: VerifyOtpResponseDto) => void = () => undefined;
    const verify = jest.fn(
      () => new Promise<VerifyOtpResponseDto>((resolve) => (answer = resolve)),
    );
    const { result } = await setup({ verify });
    await flush();

    let first!: Promise<void>;
    await act(() => {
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
