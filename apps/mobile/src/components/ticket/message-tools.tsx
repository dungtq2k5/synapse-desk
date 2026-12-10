import {
  ApiError,
  attachmentsControllerRemoveV1,
  getMessageFeedbackControllerOwnV1QueryKey,
  messageFeedbackControllerSubmitV1,
  messageFeedbackControllerWithdrawV1,
  messagesControllerUpdateV1,
  useMessageFeedbackControllerOwnV1,
  type AttachmentResponseDto,
  type MessageResponseDto,
} from '@synapsedesk/api-client';
import { useQueryClient } from '@tanstack/react-query';
import {
  PencilIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  Trash2Icon,
} from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { AccessibilityInfo, Pressable, TextInput, View } from 'react-native';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

/** Past this, a timer can't wait (setTimeout's limit is about 24.8 days). */
const LONGEST_WAIT = 2 ** 31 - 1;

/**
 * Whether now is before `until`, and false the moment it passes: the screen
 * redraws at the deadline, so Edit goes away by itself.
 */
export function useBefore(until: string | null): boolean {
  const [now, setNow] = useState(() => Date.now());
  const deadline = until ? Date.parse(until) : 0;
  useEffect(() => {
    const left = deadline - Date.now();
    if (left <= 0 || left > LONGEST_WAIT) return;
    const timer = setTimeout(() => setNow(Date.now()), left + 50);
    return () => clearTimeout(timer);
  }, [deadline]);
  return deadline > now;
}

/** The server's own words for a refusal, or the web's line without any. */
export const serverMessage = (error: unknown): string =>
  error instanceof ApiError
    ? error.message
    : 'Check your connection and try again.';

/**
 * How long a message stays editable, from its own window (the server's
 * `MESSAGE_EDIT_WINDOW_MINUTES`, which the client is never sent).
 *
 * @example editWindow({ createdAt: '2026-10-10T09:00:00Z', editableUntil: '2026-10-10T09:15:00Z' }) // '15 minutes'
 */
export function editWindow(
  message: Pick<MessageResponseDto, 'createdAt' | 'editableUntil'>,
): string {
  const minutes = Math.round(
    (Date.parse(message.editableUntil!) - Date.parse(message.createdAt)) /
      60_000,
  );
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/** "Edit" on the person's own message, while the server lets them. */
export function EditButton({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      testID="edit-message"
      role="button"
      onPress={onPress}
      hitSlop={8}
      className="flex-row items-center gap-1 rounded-md px-1.5 py-0.5 active:bg-accent"
    >
      <Icon as={PencilIcon} className="size-3" />
      <Text className="text-xs font-medium">Edit</Text>
    </Pressable>
  );
}

/**
 * The message's text as a box, then Cancel and Save, first and on the left
 * as the web's phone has them. Saved, the thread reads it again; too late
 * (the window passed while it was open), the build's line says so; any other
 * refusal says why, inline. Back cancels with the screen.
 */
export function Editor({
  ticketId,
  message,
  onDone,
  onCancel,
}: {
  ticketId: string;
  message: MessageResponseDto;
  onDone: () => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const [content, setContent] = useState(message.content);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const save = async () => {
    // Save is disabled while the box is empty.
    const text = content.trim();
    setBusy(true);
    setFailure(null);
    try {
      await messagesControllerUpdateV1(ticketId, message.id, { content: text });
      AccessibilityInfo.announceForAccessibility('Message updated');
      await queryClient.invalidateQueries({
        queryKey: [`/api/v1/tickets/${ticketId}/messages`],
      });
      onDone();
    } catch (error) {
      setFailure(
        error instanceof ApiError &&
          message.editableUntil &&
          Date.parse(message.editableUntil) <= Date.now()
          ? `You can only edit a message for ${editWindow(message)} after sending it.`
          : `Couldn’t save your changes. ${serverMessage(error)}`,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <View className="gap-2">
      <TextInput
        testID="edit-box"
        accessibilityLabel="Message"
        autoFocus
        multiline
        editable={!busy}
        value={content}
        onChangeText={setContent}
        textAlignVertical="top"
        className="min-h-16 rounded-md border-2 border-ring bg-background px-3 py-2 font-sans text-sm text-foreground"
      />
      {failure && (
        <Text role="alert" className="text-xs text-destructive">
          {failure}
        </Text>
      )}
      <View className="flex-row gap-2">
        <Button variant="outline" size="sm" disabled={busy} onPress={onCancel}>
          <Text>Cancel</Text>
        </Button>
        <Button
          testID="save-edit"
          size="sm"
          disabled={busy || !content.trim()}
          onPress={() => void save()}
        >
          <Text>Save</Text>
        </Button>
      </View>
    </View>
  );
}

/**
 * Helpful? on a stored AI message: a thumb, then an optional comment and
 * (with sources) whether they were right; once saved, Change or Remove. A
 * failure puts the thumb back and says why in one line under it, where the
 * web would toast.
 */
export function AiFeedback({
  messageId,
  cited,
}: {
  messageId: string;
  cited: boolean;
}) {
  const queryClient = useQueryClient();
  const own = useMessageFeedbackControllerOwnV1(messageId, {
    query: { retry: false },
  });
  const saved = own.data?.data ?? null;
  const [rating, setRating] = useState<1 | -1 | null>(null);
  const [text, setText] = useState('');
  const [sources, setSources] = useState<'yes' | 'no' | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const key = getMessageFeedbackControllerOwnV1QueryKey(messageId);

  const begin = (thumb: 1 | -1) => {
    setFailure(null);
    setRating(thumb);
    setText(saved?.feedbackText ?? '');
    setSources(
      saved?.citationAccurate === null || saved?.citationAccurate === undefined
        ? null
        : saved.citationAccurate
          ? 'yes'
          : 'no',
    );
  };

  const submit = async (withDetails: boolean) => {
    if (rating === null) return;
    setBusy(true);
    try {
      const answer = await messageFeedbackControllerSubmitV1(messageId, {
        rating,
        feedbackText: withDetails && text.trim() ? text.trim() : undefined,
        citationAccurate:
          withDetails && sources ? sources === 'yes' : undefined,
      });
      queryClient.setQueryData(key, answer);
    } catch (error) {
      setFailure(`Couldn’t send your feedback. ${serverMessage(error)}`);
    } finally {
      setRating(null);
      setBusy(false);
    }
  };

  const remove = async () => {
    setFailure(null);
    try {
      await messageFeedbackControllerWithdrawV1(messageId);
      queryClient.removeQueries({ queryKey: key });
      void own.refetch();
      AccessibilityInfo.announceForAccessibility('Feedback removed');
    } catch (error) {
      setFailure(`Couldn’t remove your feedback. ${serverMessage(error)}`);
    }
  };

  const failed = failure && (
    <Text role="alert" className="text-xs text-destructive">
      {failure}
    </Text>
  );

  if (saved && rating === null) {
    return (
      <View className="gap-1">
        <View className="flex-row flex-wrap items-center gap-2">
          <Text className="text-xs text-muted-foreground">
            Thanks for your feedback.
          </Text>
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0"
            onPress={() => begin(saved.rating)}
          >
            <Text className="text-xs">Change</Text>
          </Button>
          <Button
            variant="link"
            size="sm"
            className="h-auto px-0"
            onPress={() => void remove()}
          >
            <Text className="text-xs">Remove</Text>
          </Button>
        </View>
        {failed}
      </View>
    );
  }

  return (
    <View className="gap-2">
      <View className="flex-row items-center gap-1">
        <Text className="text-xs text-muted-foreground">Helpful?</Text>
        {([1, -1] as const).map((thumb) => (
          <Pressable
            key={thumb}
            role="button"
            accessibilityLabel={thumb === 1 ? 'Helpful' : 'Not helpful'}
            accessibilityState={{ selected: rating === thumb }}
            aria-pressed={rating === thumb}
            hitSlop={8}
            onPress={() => begin(thumb)}
            className={cn(
              'size-7 items-center justify-center rounded-md active:bg-accent',
              rating === thumb && 'bg-primary',
            )}
          >
            <Icon
              as={thumb === 1 ? ThumbsUpIcon : ThumbsDownIcon}
              className={cn(
                'size-3.5',
                rating === thumb
                  ? 'text-primary-foreground'
                  : 'text-muted-foreground',
              )}
            />
          </Pressable>
        ))}
      </View>
      {failed}
      {rating !== null && (
        <View className="gap-3 rounded-md border border-border bg-background p-3">
          <View className="gap-2">
            <Text className="text-sm font-medium text-foreground">
              Tell us more (optional)
            </Text>
            <TextInput
              testID="feedback-text"
              accessibilityLabel="Tell us more (optional)"
              multiline
              placeholder="What was wrong or missing?"
              value={text}
              onChangeText={setText}
              textAlignVertical="top"
              className="min-h-14 rounded-md border border-input bg-background px-3 py-2 font-sans text-sm text-foreground placeholder:text-muted-foreground"
            />
          </View>
          {cited && (
            <View
              role="radiogroup"
              accessibilityLabel="Were the sources right?"
              className="flex-row items-center gap-2"
            >
              <Text className="text-sm text-foreground">
                Were the sources right?
              </Text>
              {(['yes', 'no'] as const).map((answer) => (
                <Pressable
                  key={answer}
                  role="radio"
                  accessibilityState={{ checked: sources === answer }}
                  onPress={() => setSources(sources === answer ? null : answer)}
                  className={cn(
                    'h-8 items-center justify-center rounded-md border px-3 active:bg-accent',
                    sources === answer
                      ? 'border-primary bg-accent'
                      : 'border-input bg-background',
                  )}
                >
                  <Text className="text-sm text-foreground">
                    {answer === 'yes' ? 'Yes' : 'No'}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
          <View className="flex-row gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onPress={() => void submit(false)}
            >
              <Text>Skip</Text>
            </Button>
            <Button
              testID="send-feedback"
              size="sm"
              disabled={busy}
              onPress={() => void submit(true)}
            >
              <Text>Send feedback</Text>
            </Button>
          </View>
        </View>
      )}
    </View>
  );
}

/**
 * "Delete {file}?" in a sheet, as the web's dialog asks it: Cancel, or Delete
 * file, which runs `onConfirm` and closes once it's done. A failure says why
 * inline and keeps the sheet open.
 */
export function DeleteFileSheet({
  attachment,
  onClose,
  onConfirm,
}: {
  attachment: AttachmentResponseDto | null;
  onClose: () => void;
  onConfirm: (attachment: AttachmentResponseDto) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const close = () => {
    if (busy) return;
    setFailure(null);
    onClose();
  };
  const confirm = async (file: AttachmentResponseDto) => {
    setBusy(true);
    setFailure(null);
    try {
      await onConfirm(file);
      setBusy(false);
      onClose();
    } catch (error) {
      setFailure(`Couldn’t delete ${file.fileName}. ${serverMessage(error)}`);
      setBusy(false);
    }
  };
  return (
    <Sheet
      title={attachment ? `Delete ${attachment.fileName}?` : ''}
      description={
        attachment?.messageId
          ? 'It’s removed from this message for everyone. This can’t be undone.'
          : 'It’s removed from this ticket for everyone. This can’t be undone.'
      }
      open={attachment !== null}
      onClose={close}
    >
      {attachment && (
        <View className="gap-3 px-4 pt-2">
          {failure && (
            <Text role="alert" className="text-xs text-destructive">
              {failure}
            </Text>
          )}
          <View className="flex-row gap-2">
            <Button variant="outline" disabled={busy} onPress={close}>
              <Text>Cancel</Text>
            </Button>
            <Button
              testID="delete-file"
              variant="destructive"
              disabled={busy}
              onPress={() => void confirm(attachment)}
            >
              <Icon as={Trash2Icon} className="size-4" />
              <Text>Delete file</Text>
            </Button>
          </View>
        </View>
      )}
    </Sheet>
  );
}

/** Deletes a file, says so, and reads `queryKey` again. */
export function useDeleteFile(queryKey: string) {
  const queryClient = useQueryClient();
  return async (attachment: AttachmentResponseDto) => {
    await attachmentsControllerRemoveV1(attachment.id);
    AccessibilityInfo.announceForAccessibility(
      `${attachment.fileName} deleted`,
    );
    await queryClient.invalidateQueries({ queryKey: [queryKey] });
  };
}
