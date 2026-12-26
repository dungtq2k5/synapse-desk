import { CircleAlertIcon } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { minutesFrom } from '@synapsedesk/client-logic';

/** @example wait(61) // '2 minutes' */
const wait = (seconds: number) => {
  const minutes = minutesFrom(seconds);
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
};

/**
 * A 429, counting down from `Retry-After`; it goes once the wait is over.
 * Without `Retry-After` (auth-service's own 429s) it says to wait a few
 * minutes instead.
 *
 * @example <RetryAlert title="Too many sign-in attempts" what="sign-in is paused" seconds={error.retryAfterSeconds} />
 */
export function RetryAlert({
  title,
  what,
  seconds,
  onOver,
}: {
  title: string;
  /** "sign-in is paused", "verification is paused". */
  what: string;
  seconds: number | null;
  onOver?: () => void;
}) {
  const [left, setLeft] = useState(seconds);

  useEffect(() => {
    if (left === null) return;
    if (left <= 0) {
      onOver?.();
      return;
    }
    const timer = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(timer);
  }, [left, onOver]);

  if (left === null) {
    return (
      <Alert variant="destructive" icon={CircleAlertIcon}>
        <AlertTitle>Too many attempts</AlertTitle>
        <AlertDescription>
          For your security, this is paused. Wait a few minutes, then try again.
        </AlertDescription>
      </Alert>
    );
  }
  if (left <= 0) return null;

  return (
    <Alert
      variant="destructive"
      icon={CircleAlertIcon}
      // Once, with the wait it started from, and not at each minute that goes.
      announce={`${title}. For your security, ${what}. Try again in ${wait(seconds ?? 0)}.`}
    >
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        For your security, {what}. Try again in {wait(left)}.
      </AlertDescription>
    </Alert>
  );
}
