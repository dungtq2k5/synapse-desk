import { recordingClock } from '@synapsedesk/client-logic';
import {
  CircleAlertIcon,
  ExternalLinkIcon,
  MicIcon,
  MicOffIcon,
  RotateCwIcon,
  SquareIcon,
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
  Animated,
  Linking,
  View,
} from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { focusReader } from '@/lib/reader-focus';
import type { Dictation } from '@/lib/use-dictation';

/** How long after recording starts a press still belongs to the mic's. */
const DOUBLE_TAP_MS = 500;

/** When a screen reader has settled after the box locked and the keyboard closed. */
const SETTLED_MS = 1_000;

/**
 * A box's footer: what the box puts there (`start` at the left, `send` at the
 * right) with the mic, named "Dictate", left of Send; and in their place while
 * recording and transcribing, the voice bar, so nothing can be sent half-done.
 * The mic is off only while the box is sending.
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
  const began = useRef(0);
  useEffect(() => {
    // Stop is gone; Cancel is what's left.
    if (phase === 'transcribing') focusReader(cancel.current);
    if (phase !== 'recording') return;
    began.current = Date.now();
    // A reader on the mic is on Stop already, but a box that was being typed
    // in takes it back as it locks.
    const settled = setTimeout(() => focusReader(stop.current), SETTLED_MS);
    return () => clearTimeout(settled);
  }, [phase]);
  // The mic's second tap in a double tap lands on Stop, which it became, or on
  // Cancel, which moved under the finger: neither is meant.
  const meant = (press: () => void) => () => {
    if (recording && Date.now() - began.current < DOUBLE_TAP_MS) return;
    press();
  };
  return (
    <View className="flex-row items-center gap-3">
      {active ? <Status recording={recording} /> : start}
      <View className="ml-auto flex-row gap-2">
        {active && (
          <Button
            key="cancel"
            ref={cancel}
            testID="cancel-dictation"
            variant="outline"
            accessibilityLabel={
              recording ? 'Cancel recording' : 'Cancel transcribing'
            }
            onPress={meant(dictation.cancel)}
          >
            <Text>Cancel</Text>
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
            accessibilityLabel="Stop recording"
            onPress={meant(dictation.stop)}
          >
            <Icon as={SquareIcon} className="size-4" />
            <Text>Stop</Text>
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
              onPress={dictation.start}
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

/** What the dictation is doing, in two lines beside a dot or a spinner. */
function Status({ recording }: { recording: boolean }) {
  return (
    <View className="min-w-0 flex-1 flex-row items-center gap-3">
      {recording ? (
        <RecordingDot />
      ) : (
        <ActivityIndicator size={16} className="text-muted-foreground" />
      )}
      <View className="min-w-0 flex-1">
        <Text className="text-sm font-medium">
          {recording ? 'Recording' : 'Transcribing…'}
        </Text>
        {recording ? (
          <Clock />
        ) : (
          <Text className="text-sm text-muted-foreground">
            This takes a few seconds.
          </Text>
        )}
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
    <Text className="text-sm text-muted-foreground">
      {recordingClock(elapsed)}
    </Text>
  );
}

/** The red dot, pulsing unless the phone asks for less motion. */
function RecordingDot() {
  const [opacity] = useState(() => new Animated.Value(1));
  useEffect(() => {
    const fade = (toValue: number) =>
      Animated.timing(opacity, {
        toValue,
        duration: 1000,
        useNativeDriver: true,
      });
    const pulse = Animated.loop(Animated.sequence([fade(0.5), fade(1)]));
    let gone = false;
    void AccessibilityInfo.isReduceMotionEnabled().then((reduced) => {
      if (!reduced && !gone) pulse.start();
    });
    return () => {
      gone = true;
      pulse.stop();
    };
  }, [opacity]);
  return (
    <Animated.View testID="recording-dot" style={{ opacity }}>
      <View className="size-2.5 rounded-full bg-destructive" />
    </Animated.View>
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
