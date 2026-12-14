import type {
  OtpStatusResponseDto,
  RequestOtpResponseDto,
  VerifyOtpResponseDto,
} from '@synapsedesk/api-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkAnswer,
  checkRefusal,
  isSpent,
  pendingChallenge,
  RESEND_WAIT_SECONDS,
  resendIn,
  sendRefusal,
  type CodeChallenge,
  type CodeProblem,
} from '@synapsedesk/client-logic';
import { AccessibilityInfo } from 'react-native';

const announce = (message: string) =>
  AccessibilityInfo.announceForAccessibility(message);

/**
 * One emailed or texted code, from sending to verified, as the web's: the status first (a
 * code already out is used as it is), a new code when none is, a 60-second
 * wait before another, and every answer the check can give.
 *
 * A request refused for too many requests (429 with `Retry-After`) keeps the
 * last code usable and makes the resend wait follow the server's.
 */
export function useCodeChallenge({
  status,
  request,
  verify,
  onVerified,
}: {
  /** `GET /auth/otp/status` for this purpose, or null to send a code at once. */
  status: (() => Promise<OtpStatusResponseDto | undefined>) | null;
  request: () => Promise<RequestOtpResponseDto | undefined>;
  verify: (code: string) => Promise<VerifyOtpResponseDto | undefined>;
  onVerified?: () => void;
}) {
  const [phase, setPhase] = useState<
    'loading' | 'sending' | 'ready' | 'verifying' | 'verified'
  >('loading');
  const [challenge, setChallenge] = useState<CodeChallenge | null>(null);
  const [code, setCode] = useState('');
  const [problem, setProblem] = useState<CodeProblem | null>(null);
  /** A 429 on requesting a code: minutes until another is allowed. */
  const [limited, setLimited] = useState<{ seconds: number } | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const started = useRef(false);

  const send = useCallback(async () => {
    setPhase('sending');
    setProblem(null);
    setCode('');
    try {
      const sent = await request();
      if (sent) {
        setChallenge({
          target: sent.target,
          expiresInMinutes: sent.expiresInMinutes,
          codeLength: sent.codeLength,
        });
      }
      setLimited(null);
      setNow(Date.now());
      setResendAt(Date.now() + RESEND_WAIT_SECONDS * 1000);
      announce('Code sent.');
    } catch (failure) {
      const refused = sendRefusal(failure);
      if (refused.kind === 'limited') {
        setLimited({ seconds: refused.seconds });
        setNow(Date.now());
        setResendAt(Date.now() + refused.seconds * 1000);
      } else {
        setProblem(refused.problem);
      }
    }
    setPhase('ready');
  }, [request]);

  // On opening: the code already out, or a new one.
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      const pending = status ? await status().catch(() => undefined) : null;
      const out = pendingChallenge(pending, Date.now());
      if (out) {
        setChallenge(out);
        setPhase('ready');
      } else {
        await send();
      }
    })();
  }, [status, send]);

  // The resend countdown, announced once when it's over.
  const waiting = resendAt > now;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      const next = Date.now();
      setNow(next);
      if (next >= resendAt) announce('You can resend the code now.');
    }, 1000);
    return () => clearInterval(timer);
  }, [waiting, resendAt]);

  const check = async (value: string) => {
    if (phase === 'verifying') return;
    setPhase('verifying');
    setProblem(null);
    try {
      const answer = await verify(value);
      const wrong = checkAnswer(answer);
      if (!wrong) {
        setPhase('verified');
        onVerified?.();
        return;
      }
      setProblem(wrong);
      setCode('');
    } catch (failure) {
      setProblem(checkRefusal(failure));
    }
    setPhase('ready');
  };

  return {
    phase,
    challenge,
    code,
    setCode,
    problem,
    /** The slots can't take a code: request a new one instead. */
    spent: isSpent(problem),
    limited,
    resendIn: resendIn(resendAt, now),
    send,
    check,
  };
}
