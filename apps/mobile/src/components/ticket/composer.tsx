import { SendIcon } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';

/** How long without a keystroke before "typing" ends. */
const IDLE_MS = 3000;
/**
 * How often "typing" is said again while it goes on: the gateway relays it
 * with a 5 s life (and at most every 2 s), so one signal per burst would
 * vanish from the other side mid-sentence.
 */
const REFRESH_MS = 2000;
const MESSAGE_MAX = 20_000;

/**
 * The requester's reply box: a message and Send. `onTyping` is the typing
 * signal: on with the first keystroke, said again every 2 s while typing goes
 * on, off after 3 s without one, on sending, or when the box is emptied.
 *
 * @example <Composer onSend={live.send} onTyping={live.signalTyping} />
 */
export function Composer({
  onSend,
  onTyping,
}: {
  onSend: (content: string) => void;
  onTyping: (typing: boolean) => void;
}) {
  const [content, setContent] = useState('');
  const typing = useRef(false);
  const signalled = useRef(0);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const stopTyping = () => {
    clearTimeout(idle.current);
    if (typing.current) {
      typing.current = false;
      onTyping(false);
    }
  };

  // Leaving the ticket ends the signal's timer.
  useEffect(() => () => clearTimeout(idle.current), []);

  const change = (value: string) => {
    setContent(value);
    if (!value) return stopTyping();
    if (!typing.current || Date.now() - signalled.current >= REFRESH_MS) {
      typing.current = true;
      signalled.current = Date.now();
      onTyping(true);
    }
    clearTimeout(idle.current);
    idle.current = setTimeout(stopTyping, IDLE_MS);
  };

  const send = () => {
    const text = content.trim();
    if (!text) return;
    stopTyping();
    onSend(text);
    setContent('');
  };

  return (
    <View className="gap-3 rounded-xl border border-border bg-card p-3">
      <TextInput
        testID="reply"
        accessibilityLabel="Message"
        placeholder="Write a message…"
        multiline
        maxLength={MESSAGE_MAX}
        value={content}
        onChangeText={change}
        textAlignVertical="top"
        className="min-h-18 rounded-md border border-input bg-background px-3 py-2 font-sans text-base text-foreground placeholder:text-muted-foreground dark:bg-input/30"
      />
      <Button
        testID="send"
        className="self-end"
        disabled={!content.trim()}
        onPress={send}
      >
        <Icon as={SendIcon} className="size-4" />
        <Text>Send</Text>
      </Button>
    </View>
  );
}
