import {
  TYPING_IDLE_MS,
  TYPING_REFRESH_MS,
  type PendingSend,
} from '@synapsedesk/client-logic';
import {
  MAX_MESSAGE_CONTENT_LENGTH,
  TranscriptionSurface,
} from '@synapsedesk/contracts';
import { SendIcon } from 'lucide-react-native';
import { type ComponentRef, useEffect, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import {
  AttachButton,
  AttachmentList,
  FULL_HINT,
  useAttachPicker,
} from '@/components/attachments';
import {
  DictationAlertView,
  MicButton,
  VoiceBar,
} from '@/components/dictation';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { useAttachments, type Presign } from '@/lib/attachments';
import { useDictation } from '@/lib/use-dictation';
import { cn } from '@/lib/utils';

/**
 * The requester's reply box: a message, its files (presigned by `presign`,
 * held above the box) and Send, which waits for the files to finish
 * uploading. `onTyping` is the typing signal: on with the first keystroke,
 * said again every 2 s while typing goes on, off after 3 s without one, on
 * sending, or when the box is emptied. The mic dictates into it, which sends
 * no typing signal.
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
  const box = useRef<ComponentRef<typeof TextInput>>(null);
  const dictation = useDictation({
    surface: TranscriptionSurface.TICKET_REPLY,
    box,
    value: content,
    setValue: setContent,
  });
  const typing = useRef(false);
  const signaled = useRef(0);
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
    if (!typing.current || Date.now() - signaled.current >= TYPING_REFRESH_MS) {
      typing.current = true;
      signaled.current = Date.now();
      onTyping(true);
    }
    clearTimeout(idle.current);
    idle.current = setTimeout(stopTyping, TYPING_IDLE_MS);
  };

  const send = () => {
    const text = content.trim();
    if (!text || files.uploading) return;
    stopTyping();
    onSend(text, files.ready);
    setContent('');
    files.clear();
    attach.clearCameraOff();
    dictation.cancel();
  };

  return (
    <View className="gap-3">
      {attach.cameraOff}
      <DictationAlertView dictation={dictation} />
      <View className="gap-3 rounded-xl border border-border bg-card p-3">
        <AttachmentList files={files} />
        <TextInput
          ref={box}
          testID="reply"
          accessibilityLabel="Message"
          placeholder="Write a message…"
          multiline
          maxLength={MAX_MESSAGE_CONTENT_LENGTH}
          value={content}
          onChangeText={change}
          editable={!dictation.active}
          {...dictation.input}
          textAlignVertical="top"
          className={cn(
            'min-h-18 rounded-md border border-input bg-background px-3 py-2 font-sans text-base text-foreground placeholder:text-muted-foreground dark:bg-input/30',
            dictation.active && 'text-muted-foreground',
          )}
        />
        {dictation.active ? (
          <VoiceBar dictation={dictation} />
        ) : (
          <View className="flex-row items-center gap-3">
            <AttachButton full={files.full} onPress={attach.open} />
            {files.full && (
              <Text className="flex-1 text-xs text-muted-foreground">
                {FULL_HINT}
              </Text>
            )}
            <View className="ml-auto flex-row gap-2">
              <MicButton dictation={dictation} />
              <Button
                testID="send"
                disabled={!content.trim() || files.uploading}
                onPress={send}
              >
                <Icon as={SendIcon} className="size-4" />
                <Text>Send</Text>
              </Button>
            </View>
          </View>
        )}
        {attach.sheet}
      </View>
    </View>
  );
}
