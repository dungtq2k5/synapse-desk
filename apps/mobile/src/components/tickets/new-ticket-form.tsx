import { ApiError, ticketsControllerCreateV1 } from '@synapsedesk/api-client';
import {
  MAX_TICKET_DESCRIPTION_LENGTH,
  MAX_TICKET_TITLE_LENGTH,
  MIN_TICKET_TITLE_LENGTH,
} from '@synapsedesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { CircleAlertIcon } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import {
  AttachButton,
  AttachmentList,
  FILE_HINT,
  FULL_HINT,
  useAttachPicker,
} from '@/components/attachments';
import { Field } from '@/components/auth/field';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import {
  leaveOpeningSkipped,
  presignOpening,
  useAttachments,
} from '@/lib/attachments';
import { cn } from '@/lib/utils';

type Failure = { kind: 'failed' } | { kind: 'busy'; minutes: number };

const number = (value: number) => value.toLocaleString('en-US');

/**
 * "{n}/{max}" beside a field with a limit, as the web's: said once at 90% and
 * once at the limit, never on every keystroke.
 *
 * @example <CharacterCount length={12} max={255} /> // "12/255"
 */
export function CharacterCount({
  length,
  max,
}: {
  length: number;
  max: number;
}) {
  const text = `${number(length)}/${number(max)}`;
  const level = length >= max ? 2 : length >= max * 0.9 ? 1 : 0;
  const said = useRef(level);
  useEffect(() => {
    if (level > said.current) AccessibilityInfo.announceForAccessibility(text);
    said.current = level;
  }, [level, text]);
  return (
    <Text
      className={cn(
        'text-xs tabular-nums text-muted-foreground',
        length > max && 'text-destructive',
      )}
    >
      {text}
    </Text>
  );
}

/**
 * A new ticket, as the web's end user raises one: a title and a description,
 * each with its limit from contracts, and up to five files. A refusal for too many keeps the text
 * and says when to try again; any other failure keeps it too. Created, the
 * ticket replaces the form, so back leads to My requests.
 */
export function NewTicketForm() {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [errors, setErrors] = useState<{
    title?: string;
    description?: string;
  }>({});
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const files = useAttachments(presignOpening);
  const attach = useAttachPicker(files);

  const submit = async () => {
    const next = {
      title:
        title.trim().length < MIN_TICKET_TITLE_LENGTH
          ? `Enter a title of at least ${MIN_TICKET_TITLE_LENGTH} characters.`
          : undefined,
      description: !description.trim() ? 'Describe what you need.' : undefined,
    };
    setErrors(next);
    if (next.title || next.description || files.uploading) return;
    setBusy(true);
    setFailure(null);
    try {
      const answer = await ticketsControllerCreateV1({
        title: title.trim(),
        description: description.trim(),
        attachments: files.ready,
      });
      if (!answer.data) throw new Error('The new ticket had no data');
      leaveOpeningSkipped(answer.data.id, answer.data.skippedAttachments);
      void queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] });
      AccessibilityInfo.announceForAccessibility(
        `Ticket #${answer.data.ticketNumber} created`,
      );
      router.replace(`/tickets/${answer.data.id}`);
    } catch (error) {
      setFailure(
        error instanceof ApiError && error.status === 429
          ? {
              kind: 'busy',
              minutes: Math.max(
                1,
                Math.ceil((error.retryAfterSeconds ?? 60) / 60),
              ),
            }
          : { kind: 'failed' },
      );
      setBusy(false);
    }
  };

  return (
    <KeyboardAwareScrollView
      keyboardShouldPersistTaps="handled"
      bottomOffset={24}
      contentContainerClassName="gap-4 p-4"
    >
      <View className="gap-1">
        <Text role="heading" className="text-2xl font-semibold tracking-tight">
          New ticket
        </Text>
        <Text className="text-sm text-muted-foreground">
          Tell us what you need. We’ll reply in the ticket.
        </Text>
      </View>

      {failure && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          {failure.kind === 'busy' ? (
            <>
              <AlertTitle>Too many new tickets</AlertTitle>
              <AlertDescription>
                {`You’ve created several tickets in a short time. Try again in ${failure.minutes} ${failure.minutes === 1 ? 'minute' : 'minutes'}.`}
              </AlertDescription>
            </>
          ) : (
            <>
              <AlertTitle>Couldn’t create your ticket</AlertTitle>
              <AlertDescription>
                Something went wrong on our side. Your text and files are still
                here; try again.
              </AlertDescription>
            </>
          )}
        </Alert>
      )}

      <Field
        announce
        label="Title"
        labelAside={
          <CharacterCount length={title.length} max={MAX_TICKET_TITLE_LENGTH} />
        }
        error={errors.title}
      >
        <Input
          testID="new-title"
          accessibilityLabel="Title"
          autoFocus
          invalid={Boolean(errors.title)}
          maxLength={MAX_TICKET_TITLE_LENGTH}
          placeholder="Summarize it in a few words"
          editable={!busy}
          value={title}
          onChangeText={setTitle}
        />
      </Field>
      <Field
        announce
        label="Description"
        labelAside={
          <CharacterCount
            length={description.length}
            max={MAX_TICKET_DESCRIPTION_LENGTH}
          />
        }
        error={errors.description}
      >
        <Input
          testID="new-description"
          accessibilityLabel="Description"
          invalid={Boolean(errors.description)}
          multiline
          textAlignVertical="top"
          maxLength={MAX_TICKET_DESCRIPTION_LENGTH}
          placeholder="What happened, and what do you need?"
          editable={!busy}
          value={description}
          onChangeText={setDescription}
          className="h-36 py-2"
        />
      </Field>

      <View accessibilityLabel="Attachments (optional)" className="gap-2">
        <Text className="text-sm font-medium leading-none">
          Attachments (optional)
        </Text>
        {attach.cameraOff}
        <View className="flex-row items-center gap-2">
          <AttachButton
            full={files.full}
            disabled={busy}
            onPress={attach.open}
          />
          <Text className="flex-1 text-xs text-muted-foreground">
            {files.full ? FULL_HINT : FILE_HINT}
          </Text>
        </View>
        <AttachmentList files={files} />
        {attach.sheet}
      </View>

      {files.uploading && (
        <Text className="text-xs text-muted-foreground">
          Wait for your files to finish uploading.
        </Text>
      )}
      <View className="flex-row gap-2">
        <Button variant="outline" onPress={() => router.back()}>
          <Text>Cancel</Text>
        </Button>
        <Button
          testID="create-ticket"
          disabled={busy || files.uploading}
          accessibilityState={{ busy, disabled: busy || files.uploading }}
          onPress={() => void submit()}
        >
          <Text>{busy ? 'Creating…' : 'Create ticket'}</Text>
        </Button>
      </View>
    </KeyboardAwareScrollView>
  );
}
