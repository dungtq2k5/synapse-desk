import {
  nextWave,
  recordingClock,
  SILENT_WAVE,
  WAVE_BAR_MS,
} from '@synapsedesk/client-logic';
import {
  CircleAlertIcon,
  ExternalLinkIcon,
  MicIcon,
  MicOffIcon,
  RotateCwIcon,
  SquareIcon,
  XIcon,
} from 'lucide-react-native';
import {
  type ComponentRef,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Linking,
  View,
} from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { focusReader } from '@/lib/reader-focus';
import type { Dictation } from '@/lib/use-dictation';
import { cn } from '@/lib/utils';

/** When a screen reader has settled after the box locked and the keyboard closed. */
const SETTLED_MS = 1_000;

/**
 * A box's footer: what the box puts there (`start` at the left, `send` at the
 * right) with the mic, named "Dictate", left of Send. While recording, `start`
 * stays and the rest is the voice's wave, the time, Cancel and Stop; while
 * transcribing, a line saying so and Cancel: nothing can be sent half-done.
 * The mic is off only while the box is sending. The box turns its own `start`
 * off while `dictation.active`.
 *
 * @example <DictationFooter dictation={dictation} start={<AttachButton … />} send={<Button … />} />
 */
export function DictationFooter({
  dictation,
  start,
  send,
}: {
  dictation: Dictation;
  start: ReactNode;
  send: ReactNode;
}) {
  const { phase, active } = dictation;
  const recording = phase === 'recording';
  const cancel = useRef<ComponentRef<typeof Button>>(null);
  const stop = useRef<ComponentRef<typeof Button>>(null);
  useEffect(() => {
    // Stop is gone; Cancel is what's left.
    if (phase === 'transcribing') focusReader(cancel.current);
    if (phase !== 'recording') return;
    // A reader on the mic is on Stop already, but a box that was being typed
    // in takes it back as it locks.
    const settled = setTimeout(() => focusReader(stop.current), SETTLED_MS);
    return () => clearTimeout(settled);
  }, [phase]);
  // The second tap of a double tap lands on whatever took the button's place.
  const meant = (press: () => void) => () => {
    if (!dictation.settling()) press();
  };
  return (
    <View className={cn('flex-row items-center', active ? 'gap-2' : 'gap-3')}>
      {start}
      {recording && (
        <>
          <Wave level={dictation.level} />
          <Clock />
        </>
      )}
      {phase === 'transcribing' && (
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <ActivityIndicator size={16} className="text-muted-foreground" />
          <Text className="shrink text-sm font-medium">Transcribing…</Text>
        </View>
      )}
      <View className="ml-auto flex-row gap-2">
        {active && (
          <Button
            key="cancel"
            ref={cancel}
            testID="cancel-dictation"
            variant="outline"
            size="icon"
            accessibilityLabel={
              recording ? 'Cancel recording' : 'Cancel transcribing'
            }
            onPress={meant(dictation.cancel)}
          >
            <Icon as={XIcon} className="size-4" />
          </Button>
        )}
        {/* One button, by its key: the mic becomes Stop. As two, Android moves
            focus off the mic it removes to Cancel, which takes its place, and
            a screen reader's next double tap throws the recording away. */}
        {recording ? (
          <Button
            key="mic"
            ref={stop}
            testID="stop-recording"
            size="icon"
            accessibilityLabel="Stop recording"
            onPress={meant(dictation.stop)}
          >
            <Icon as={SquareIcon} className="size-4" />
          </Button>
        ) : (
          !active && (
            <Button
              key="mic"
              testID="dictate"
              variant="ghost"
              size="icon"
              accessibilityLabel="Dictate"
              disabled={dictation.locked}
              onPress={meant(dictation.start)}
            >
              <Icon as={MicIcon} className="size-4" />
            </Button>
          )
        )}
        {!active && send}
      </View>
    </View>
  );
}

/** The time since it appeared, against the minute: "0:12 / 1:00". */
function Clock() {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const tick = setInterval(() => setElapsed(Date.now() - started), 250);
    return () => clearInterval(tick);
  }, []);
  return (
    <Text
      numberOfLines={1}
      className="shrink-0 text-sm text-muted-foreground"
      // Digits of one width, so the wave's edge stays still. NativeWind drops
      // the `tabular-nums` class.
      style={{ fontVariant: ['tabular-nums'] }}
    >
      {recordingClock(elapsed)}
    </Text>
  );
}

/**
 * The voice as moving bars, a new one at the right every 100 ms and the oldest
 * cut off at the left, or a still red dot when the phone asks for less motion.
 * Decorative: a screen reader never lands on it.
 */
function Wave({ level }: { level: () => number }) {
  // Null until the phone answers, so nothing moves before that.
  const [reduced, setReduced] = useState<boolean | null>(null);
  const [wave, setWave] = useState(SILENT_WAVE);
  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduced);
  }, []);
  useEffect(() => {
    if (reduced !== false) return;
    const tick = setInterval(() => {
      // Read here: React may run an updater twice, and each read starts anew.
      const now = level();
      setWave((held) => nextWave(held, now));
    }, WAVE_BAR_MS);
    return () => clearInterval(tick);
  }, [reduced, level]);
  return (
    <View
      testID="wave"
      aria-hidden
      className="h-6 min-w-0 flex-1 flex-row items-center justify-end gap-[3px] overflow-hidden"
    >
      {reduced && (
        <View
          testID="recording-dot"
          className="size-2.5 rounded-full bg-destructive"
        />
      )}
      {reduced === false &&
        wave.map((height, index) => (
          <View
            key={index}
            className="w-[3px] shrink-0 rounded-full bg-foreground"
            style={{ height }}
          />
        ))}
    </View>
  );
}

/** A dictation's inline alert, above the box: never a toast. */
export function DictationAlertView({
  dictation,
  className,
}: {
  dictation: Dictation;
  className?: string;
}) {
  const { alert } = dictation;
  if (!alert) return null;
  const failed = alert.kind === 'failed';
  return (
    <Alert
      announce
      className={className}
      variant={failed ? 'destructive' : 'warning'}
      icon={failed ? CircleAlertIcon : MicOffIcon}
    >
      <AlertTitle>{alert.title}</AlertTitle>
      <AlertDescription>{alert.text}</AlertDescription>
      {alert.kind === 'off' && (
        <Button
          variant="outline"
          size="sm"
          className="ml-7 mt-2 self-start"
          onPress={() => void Linking.openSettings()}
        >
          <Icon as={ExternalLinkIcon} className="size-4" />
          <Text>Open Android settings</Text>
        </Button>
      )}
      {alert.retry && (
        <Button
          testID="retry-dictation"
          variant="outline"
          size="sm"
          className="ml-7 mt-2 self-start"
          disabled={dictation.locked}
          onPress={dictation.retry}
        >
          <Icon as={RotateCwIcon} className="size-4" />
          <Text>Try again</Text>
        </Button>
      )}
    </Alert>
  );
}
