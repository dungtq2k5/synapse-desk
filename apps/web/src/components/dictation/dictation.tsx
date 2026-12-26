'use client';

import {
  nextWave,
  recordingClock,
  SILENT_WAVE,
  WAVE_BAR_MS,
} from '@synapsedesk/client-logic';
import {
  CircleAlertIcon,
  MicIcon,
  MicOffIcon,
  SquareIcon,
  XIcon,
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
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
 * be sent half-done: the box's own paperclip (`start`, turned off by the box),
 * the voice's wave and the time, then Cancel and Stop. Focus moves to Stop,
 * then to Cancel; the time is not a live region. The row's own width, not the
 * window's, decides between words and icons: beside a ticket's details it's
 * narrow in a wide window.
 *
 * @example <VoiceBar dictation={dictation} start={<Button disabled …/>} />
 */
export function VoiceBar({
  dictation,
  start,
}: {
  dictation: Dictation;
  start: ReactNode;
}) {
  const stop = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const recording = dictation.phase === 'recording';

  const { leaving, setNext } = dictation;
  useEffect(() => {
    const button = (recording ? stop : cancel).current;
    setNext(button);
    if (!leaving) button?.focus();
    return () => setNext(null);
    // When the buttons change, not when the leave dialog goes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording]);

  const meant = (press: () => void) => () => {
    if (!dictation.settling()) press();
  };

  return (
    <div className="@container">
      <div className="flex items-center gap-2 text-sm @min-[30rem]:gap-3">
        {start}
        {recording ? (
          <>
            <Wave level={dictation.level} />
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {recordingClock(dictation.elapsed)}
            </span>
          </>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <Spinner className="size-4 shrink-0 text-muted-foreground" />
            <span className="font-medium">Transcribing…</span>
            <span className="text-muted-foreground @max-[30rem]:hidden">
              This takes a few seconds.
            </span>
          </div>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button
            ref={cancel}
            type="button"
            variant="outline"
            className={NARROW_ICON}
            aria-label={recording ? 'Cancel recording' : 'Cancel transcribing'}
            onKeyDown={ignoreRepeats}
            onClick={meant(dictation.cancel)}
          >
            <XIcon aria-hidden className="@min-[30rem]:hidden" />
            <span className="@max-[30rem]:hidden">Cancel</span>
          </Button>
          {recording && (
            <Button
              ref={stop}
              type="button"
              className={NARROW_ICON}
              aria-label="Stop recording"
              onKeyDown={ignoreRepeats}
              onClick={meant(dictation.stop)}
            >
              <SquareIcon aria-hidden />
              <span className="@max-[30rem]:hidden">Stop</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** In a narrow row a button of the bar is its icon alone, 36 px square. */
const NARROW_ICON =
  '@max-[30rem]:size-9 @max-[30rem]:has-[>svg]:px-0 @min-[30rem]:has-[>svg]:px-4';

/**
 * The voice as moving bars, a new one at the right every 100 ms and the oldest
 * cut off at the left, or a still red dot when the person asked for less
 * motion. Decorative.
 */
function Wave({ level }: { level: () => number }) {
  const still = useReducedMotion();
  const [wave, setWave] = useState(SILENT_WAVE);
  useEffect(() => {
    if (still) return;
    const tick = globalThis.setInterval(() => {
      // Read here: React may run an updater twice.
      const now = level();
      setWave((held) => nextWave(held, now));
    }, WAVE_BAR_MS);
    return () => globalThis.clearInterval(tick);
  }, [still, level]);

  if (still) {
    return (
      <span
        aria-hidden
        data-wave="still"
        className="size-2.5 shrink-0 rounded-full bg-destructive"
      />
    );
  }
  return (
    <span
      aria-hidden
      data-wave="moving"
      // All 40 bars, 3 px each and 3 px apart; it gives way first.
      className="flex h-6 w-[237px] min-w-0 items-center justify-end gap-[3px] overflow-hidden @max-[30rem]:flex-1"
    >
      {wave.map((height, index) => (
        <span
          key={index}
          className="w-[3px] shrink-0 rounded-full bg-foreground"
          style={{ height }}
        />
      ))}
    </span>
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

/**
 * Asked when a link is pressed while recording or transcribing. The words are
 * the same for both, since one turns into the other behind the dialog, and it
 * stays open when either ends: an unsent message isn't kept.
 */
export function LeaveDictationDialog({ dictation }: { dictation: Dictation }) {
  return (
    <AlertDialog
      open={dictation.leaving}
      onOpenChange={(open) => !open && dictation.stay()}
    >
      <AlertDialogContent onCloseAutoFocus={dictation.onLeaveClosed}>
        <AlertDialogHeader>
          <AlertDialogTitle>Discard your recording?</AlertDialogTitle>
          <AlertDialogDescription>
            If you leave this page, you’ll lose what you said.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel autoFocus>Stay on this page</AlertDialogCancel>
          <AlertDialogAction onClick={dictation.discard}>
            Discard recording
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
