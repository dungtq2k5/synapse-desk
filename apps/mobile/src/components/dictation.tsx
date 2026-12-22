import { recordingClock } from '@synapsedesk/client-logic';
import {
  CircleAlertIcon,
  ExternalLinkIcon,
  MicIcon,
  MicOffIcon,
  RotateCwIcon,
  SquareIcon,
} from 'lucide-react-native';
import { useEffect, useState } from 'react';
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
import type { Dictation } from '@/lib/use-dictation';

/** The mic, left of Send, named "Dictate". Off only while the box is sending. */
export function MicButton({ dictation }: { dictation: Dictation }) {
  return (
    <Button
      testID="dictate"
      variant="ghost"
      size="icon"
      accessibilityLabel="Dictate"
      disabled={dictation.locked}
      onPress={dictation.start}
    >
      <Icon as={MicIcon} className="size-4" />
    </Button>
  );
}

/**
 * Takes the footer's place while recording and transcribing, so nothing can
 * be sent half-done.
 */
export function VoiceBar({ dictation }: { dictation: Dictation }) {
  const recording = dictation.phase === 'recording';
  return (
    <View className="flex-row items-center gap-3">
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
      <View className="flex-row gap-2">
        <Button
          testID="cancel-dictation"
          variant="outline"
          accessibilityLabel={
            recording ? 'Cancel recording' : 'Cancel transcribing'
          }
          onPress={dictation.cancel}
        >
          <Text>Cancel</Text>
        </Button>
        {recording && (
          <Button
            testID="stop-recording"
            accessibilityLabel="Stop recording"
            onPress={dictation.stop}
          >
            <Icon as={SquareIcon} className="size-4" />
            <Text>Stop</Text>
          </Button>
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
