'use client';

import { recordingClock } from '@synapsedesk/client-logic';
import { CircleAlertIcon, MicIcon, MicOffIcon, SquareIcon } from 'lucide-react';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import type { Dictation } from './use-dictation';

/** The mic, left of Send. Off only while the box itself is locked. */
export function MicButton({
  dictation,
  disabled,
  onPress,
}: {
  dictation: Dictation;
  disabled?: boolean;
  /** Before recording starts, for what the box must undo first (Preview). */
  onPress?: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label="Dictate"
      disabled={disabled}
      onClick={() => {
        if (dictation.settling()) return;
        onPress?.();
        dictation.start();
      }}
    >
      <MicIcon aria-hidden />
    </Button>
  );
}

/** A held Enter keeps pressing whatever has the focus, which moved here. */
const ignoreRepeats = (event: KeyboardEvent) => {
  if (event.repeat) event.preventDefault();
};

/**
 * Takes the footer's place while recording and transcribing, so nothing can
 * be sent half-done. Focus moves to Stop, then to Cancel; the time is not a
 * live region.
 */
export function VoiceBar({ dictation }: { dictation: Dictation }) {
  const stop = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const recording = dictation.phase === 'recording';

  useEffect(() => {
    (recording ? stop : cancel).current?.focus();
  }, [recording]);

  const meant = (press: () => void) => () => {
    if (!dictation.settling()) press();
  };

  return (
    <div className="flex items-center gap-3">
      {recording ? (
        <span
          aria-hidden
          className="size-2.5 shrink-0 rounded-full bg-destructive motion-safe:animate-pulse"
        />
      ) : (
        <Spinner className="size-4 shrink-0 text-muted-foreground" />
      )}
      <div className="flex min-w-0 flex-col text-sm sm:flex-row sm:items-center sm:gap-2">
        {recording ? (
          <>
            <span className="font-medium">Recording</span>
            <span className="text-muted-foreground tabular-nums">
              {recordingClock(dictation.elapsed)}
            </span>
          </>
        ) : (
          <>
            <span className="font-medium">Transcribing…</span>
            <span className="text-muted-foreground">
              This takes a few seconds.
            </span>
          </>
        )}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <Button
          ref={cancel}
          type="button"
          variant="outline"
          aria-label={recording ? 'Cancel recording' : 'Cancel transcribing'}
          onKeyDown={ignoreRepeats}
          onClick={meant(dictation.cancel)}
        >
          Cancel
        </Button>
        {recording && (
          <Button
            ref={stop}
            type="button"
            aria-label="Stop recording"
            onKeyDown={ignoreRepeats}
            onClick={meant(dictation.stop)}
          >
            <SquareIcon aria-hidden />
            Stop
          </Button>
        )}
      </div>
    </div>
  );
}

/** A dictation's inline alert: never a toast. */
export function DictationAlertView({ dictation }: { dictation: Dictation }) {
  const { alert } = dictation;
  if (!alert) return null;
  const mic = alert.kind === 'mic';
  return (
    <Alert variant={mic ? 'warning' : 'destructive'} role="alert">
      {mic ? <MicOffIcon aria-hidden /> : <CircleAlertIcon aria-hidden />}
      <AlertTitle>{alert.title}</AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-2">
        {alert.text}
        {alert.retry && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={dictation.locked}
            onClick={dictation.retry}
          >
            Try again
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
