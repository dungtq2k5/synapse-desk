import type { PendingSend } from '@synapsedesk/client-logic';
import { MAX_MESSAGE_CONTENT_LENGTH } from '@synapsedesk/contracts';
import { SendIcon } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import {
  AttachButton,
  AttachmentList,
  FULL_HINT,
  useAttachPicker,
} from '@/components/attachments';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAttachments, type Presign } from '@/lib/attachments';

/** How long without a keystroke before "typing" ends. */
const IDLE_MS = 3000;
/**
 * How often "typing" is said again while it goes on: the gateway relays it
 * with a 5 s life (and at most every 2 s), so one signal per burst would
 * vanish from the other side mid-sentence.
 */
const REFRESH_MS = 2000;

/**
 * The requester's reply box: a message, its files (presigned by `presign`,
 * held above the box) and Send, which waits for the files to finish
 * uploading. `onTyping` is the typing signal: on with the first keystroke,
 * said again every 2 s while typing goes on, off after 3 s without one, on
 * sending, or when the box is emptied.
 *
 * @example <Composer onSend={live.send} onTyping={live.signalTyping} presign={presignReply} />
 */
export function Composer({
  onSend,
  onTyping,
  presign,
}: {
  onSend: (content: string, attachments: PendingSend['attachments']) => void;
  onTyping: (typing: boolean) => void;
  presign: Presign;
}) {
  const [content, setContent] = useState('');
  const files = useAttachments(presign);
  const attach = useAttachPicker(files);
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
    if (!text || files.uploading) return;
    stopTyping();
    onSend(text, files.ready);
    setContent('');
    files.clear();
    attach.clearCameraOff();
  };

  return (
    <View className="gap-3">
      {attach.cameraOff}
      <View className="gap-3 rounded-xl border border-border bg-card p-3">
        <AttachmentList files={files} />
        <TextInput
          testID="reply"
          accessibilityLabel="Message"
          placeholder="Write a message…"
          multiline
          maxLength={MAX_MESSAGE_CONTENT_LENGTH}
          value={content}
          onChangeText={change}
          textAlignVertical="top"
          className="min-h-18 rounded-md border border-input bg-background px-3 py-2 font-sans text-base text-foreground placeholder:text-muted-foreground dark:bg-input/30"
        />
        <View className="flex-row items-center gap-3">
          <AttachButton full={files.full} onPress={attach.open} />
          {files.full && (
            <Text className="flex-1 text-xs text-muted-foreground">
              {FULL_HINT}
            </Text>
          )}
          <Button
            testID="send"
            className="ml-auto"
            disabled={!content.trim() || files.uploading}
            onPress={send}
          >
            <Icon as={SendIcon} className="size-4" />
            <Text>Send</Text>
          </Button>
        </View>
        {attach.sheet}
      </View>
    </View>
  );
}
