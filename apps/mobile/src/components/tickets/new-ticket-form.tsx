import { ticketsControllerCreateV1 } from '@synapsedesk/api-client';
import {
  questionIds,
  sendQuestion,
  FILE_HINT,
  FILES_FULL_HINT,
} from '@synapsedesk/client-logic';
import {
  MAX_TICKET_DESCRIPTION_LENGTH,
  MAX_TICKET_TITLE_LENGTH,
  MIN_TICKET_TITLE_LENGTH,
} from '@synapsedesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { randomUUID } from 'expo-crypto';
import { router } from 'expo-router';
import { CircleAlertIcon, InfoIcon } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import {
  AttachButton,
  AttachmentList,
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

type Failure =
  | { kind: 'failed' }
  | { kind: 'busy'; minutes: number }
  /** No answer through every retry: it may arrive in My requests. */
  | { kind: 'pending' };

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
        'text-xs text-muted-foreground',
        length > max && 'text-destructive',
      )}
      // NativeWind drops the `tabular-nums` class.
      style={{ fontVariant: ['tabular-nums'] }}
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
  // One id per request, kept while its title, description and files stay the
  // same, so a retry (the person's, or `sendQuestion`'s own) never makes a
  // second ticket. expo-crypto's: Hermes has no global `crypto`.
  const ids = useRef(questionIds(() => randomUUID()));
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
    const body = {
      title: title.trim(),
      description: description.trim(),
      attachments: files.ready,
      clientRequestId: ids.current.for(
        JSON.stringify([title.trim(), description.trim()]),
        files.ready.map((file) => file.objectPath),
      ),
    };
    const outcome = await sendQuestion(() => ticketsControllerCreateV1(body));
    const created = outcome.kind === 'sent' ? outcome.value.data : undefined;
    if (created) {
      leaveOpeningSkipped(created.id, created.skippedAttachments);
      void queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] });
      AccessibilityInfo.announceForAccessibility(
        `Ticket #${created.ticketNumber} created`,
      );
      router.replace(`/tickets/${created.id}`);
      return;
    }
    setFailure(
      outcome.kind === 'busy'
        ? {
            kind: 'busy',
            minutes: Math.max(
              1,
              Math.ceil((outcome.retryAfterSeconds ?? 60) / 60),
            ),
          }
        : outcome.kind === 'pending'
          ? { kind: 'pending' }
          : { kind: 'failed' },
    );
    if (outcome.kind === 'pending') {
      AccessibilityInfo.announceForAccessibility(
        'Your request is still being sent',
      );
    }
    setBusy(false);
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

      {failure?.kind === 'pending' && (
        <Alert variant="info" icon={InfoIcon}>
          <AlertTitle>Your request is still being sent</AlertTitle>
          <AlertDescription>
            It will appear in{' '}
            <Text
              role="link"
              className="text-primary underline"
              onPress={() => router.navigate('/requests')}
            >
              My requests
            </Text>
            . There’s no need to send it again.
          </AlertDescription>
        </Alert>
      )}
      {failure && failure.kind !== 'pending' && (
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
            {files.full ? FILES_FULL_HINT : FILE_HINT}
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
