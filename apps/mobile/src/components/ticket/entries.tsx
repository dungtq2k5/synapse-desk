import {
  attachmentsControllerDownloadV1,
  type AttachmentResponseDto,
  type DraftCitationResponseDto,
  type MessageResponseDto,
} from '@synapsedesk/api-client';
import {
  BookOpenIcon,
  BotIcon,
  CircleAlertIcon,
  EyeOffIcon,
  FileTextIcon,
  LockIcon,
  RotateCwIcon,
  SearchXIcon,
  SquareIcon,
  Trash2Icon,
  UsersIcon,
  ZapOffIcon,
  type LucideIcon,
} from 'lucide-react-native';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Linking, Pressable, View } from 'react-native';
import { Markdown } from '@/components/markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text, TextClassContext } from '@/components/ui/text';
import {
  andList,
  clockTime,
  fileSize,
  initials,
} from '@synapsedesk/client-logic';
import type {
  LiveAnswer,
  Notice,
  PendingSend,
} from '@synapsedesk/client-logic';
import { cn } from '@/lib/utils';

/** Who is reading: decides each footer's wording and the "Ask a person" offer. */
export type Perspective = 'agent' | 'requester' | 'requester-escalated';

/** Left for everyone else, right for mine; capped at a readable width. */
function Side({ mine, children }: { mine: boolean; children: ReactNode }) {
  return (
    <View className={cn('flex-row', mine ? 'justify-end' : 'justify-start')}>
      <View className="w-[85%]">{children}</View>
    </View>
  );
}

function Time({ at, edited }: { at: string; edited?: string | null }) {
  return (
    <Text className="text-xs text-muted-foreground">
      {clockTime(at)}
      {edited ? ' · Edited' : ''}
    </Text>
  );
}

/**
 * A person's entry: a reply, an internal note, or the ticket's description.
 * On the left it names its author; on the right (mine) only the time.
 */
export function PersonEntry({
  mine,
  name,
  unknown,
  role,
  at,
  editedAt,
  note,
  removed,
  attachments,
  skipped,
  onDeleteAttachment,
  markdown,
  actions,
  editor,
  children,
}: {
  mine: boolean;
  name: string | null;
  /** An id is set but its name didn't resolve. */
  unknown?: boolean;
  role: 'Requester' | 'Support agent';
  at: string;
  editedAt?: string | null;
  note?: boolean;
  removed?: boolean;
  attachments?: AttachmentResponseDto[];
  /** Files it went without, said under it. */
  skipped?: Skipped;
  /** Given, each file has a Delete beside it, which calls this. */
  onDeleteAttachment?: (attachment: AttachmentResponseDto) => void;
  /** An agent's words render as Markdown; a requester's stay as typed. */
  markdown?: boolean;
  /** What the reader may do to it (Edit), beside the header, not in it. */
  actions?: ReactNode;
  /** In place of the text while it's being edited. */
  editor?: ReactNode;
  children: string;
}) {
  const author = mine ? 'You' : (name ?? 'Unknown user');
  const [surface, text] = note
    ? ['border-dashed border-note-border bg-note-bg', 'text-sm text-note-fg']
    : mine
      ? ['border-border bg-card', 'text-sm text-card-foreground']
      : role === 'Support agent'
        ? [
            'border-author-agent-border bg-author-agent-bg',
            'text-sm text-author-agent-fg',
          ]
        : [
            'border-author-user-border bg-author-user-bg',
            'text-sm text-author-user-fg',
          ];

  return (
    <Side mine={mine}>
      <TextClassContext.Provider value={text}>
        <View
          accessibilityLabel={author}
          className={cn('gap-2 rounded-lg border p-4', surface)}
        >
          <View
            className={cn(
              'flex-row flex-wrap items-center gap-x-2 gap-y-1',
              mine && !note && 'justify-end',
            )}
          >
            {mine && !note && actions}
            {note && (
              <View className="flex-row items-center gap-1">
                <Icon as={LockIcon} className="size-3.5" />
                <Text className="text-xs font-medium">
                  INTERNAL NOTE · Only agents can see this
                </Text>
              </View>
            )}
            {!mine && (
              <>
                <Avatar name={unknown ? null : name} />
                <Text
                  className={cn(
                    'text-xs font-medium',
                    unknown && 'text-muted-foreground',
                  )}
                >
                  {name ?? 'Unknown user'}
                </Text>
                <Text className="text-xs">· {role} ·</Text>
              </>
            )}
            <Time at={at} edited={editedAt} />
            {(!mine || note) && actions && (
              <View className="ml-auto">{actions}</View>
            )}
          </View>
          {removed ? (
            <Removed />
          ) : editor ? (
            editor
          ) : markdown ? (
            <Markdown>{children}</Markdown>
          ) : (
            <Text selectable>{children}</Text>
          )}
          {!removed && attachments && attachments.length > 0 && (
            <View className="flex-row flex-wrap gap-2">
              {attachments.map((attachment) => (
                <View
                  key={attachment.id}
                  className="flex-row items-center gap-1"
                >
                  <AttachmentChip attachment={attachment} />
                  {onDeleteAttachment && (
                    <Button
                      variant="ghost"
                      size="icon"
                      accessibilityLabel={`Delete ${attachment.fileName}`}
                      onPress={() => onDeleteAttachment(attachment)}
                    >
                      <Icon as={Trash2Icon} className="size-4" />
                    </Button>
                  )}
                </View>
              ))}
            </View>
          )}
          {!removed && <SkippedNotice skipped={skipped} />}
        </View>
      </TextClassContext.Provider>
    </Side>
  );
}

/** Files a message went without, and who did. */
export type Skipped = { by: 'send' | 'assistant'; names: string[] };

/**
 * A notice inside an entry about files it went without: files that failed to
 * attach when it was sent, or files attached that the assistant didn't read.
 */
function SkippedNotice({ skipped }: { skipped?: Skipped }) {
  if (!skipped || skipped.names.length === 0) return null;
  return (
    <View className="flex-row items-start gap-2">
      <Icon as={CircleAlertIcon} className="mt-0.5 size-3.5" />
      <Text className="min-w-0 flex-1 text-xs">{skippedText(skipped)}</Text>
    </View>
  );
}

/**
 * @example skippedText({ by: 'assistant', names: ['invoice.heic'] }) // 'The assistant couldn’t read invoice.heic; the support team can still see it.'
 */
export function skippedText({ by, names }: Skipped): string {
  const files = andList(names);
  const one = names.length === 1;
  return by === 'send'
    ? `We couldn’t attach ${files}, so the answer doesn’t use ${one ? 'it' : 'them'}. You can attach ${one ? 'it' : 'them'} again below.`
    : `The assistant couldn’t read ${files}; the support team can still see ${one ? 'it' : 'them'}.`;
}

function Removed() {
  return (
    <View className="flex-row items-center gap-2">
      <Icon as={EyeOffIcon} className="size-4 text-muted-foreground" />
      <Text className="text-muted-foreground">This message was removed.</Text>
    </View>
  );
}

/** Initials in a circle, or a figure for a name that didn't resolve. */
function Avatar({ name }: { name: string | null }) {
  return (
    <View className="size-6 items-center justify-center rounded-full bg-secondary">
      <Text className="text-[11px] font-medium text-secondary-foreground">
        {name ? initials(name) : '?'}
      </Text>
    </View>
  );
}

/** A file on an entry: opens through a short-lived download link. */
function AttachmentChip({ attachment }: { attachment: AttachmentResponseDto }) {
  const [failed, setFailed] = useState(false);
  const open = async () => {
    setFailed(false);
    try {
      const answer = await attachmentsControllerDownloadV1(attachment.id);
      if (!answer.data) throw new Error('No download link');
      await Linking.openURL(answer.data.downloadUrl);
    } catch {
      setFailed(true);
    }
  };
  return (
    <View className="gap-1">
      <Pressable
        role="link"
        onPress={() => void open()}
        className="flex-row items-center gap-2 rounded-md border border-input bg-background px-2 py-1 active:bg-accent"
      >
        <Icon as={FileTextIcon} className="size-4 text-muted-foreground" />
        <Text className="font-medium text-foreground">
          {attachment.fileName}
        </Text>
        <Text className="text-xs text-muted-foreground">
          {fileSize(attachment.fileSizeBytes)}
        </Text>
      </Pressable>
      {failed && (
        <Text role="alert" className="text-xs text-destructive">
          {`Couldn’t open ${attachment.fileName}. Check your connection and try again.`}
        </Text>
      )}
    </View>
  );
}

/** The AI's frame: left, the AI surface and its teal rule, the AI label. */
function AiFrame({
  label,
  sources,
  at,
  busy,
  children,
}: {
  label: 'AI answer' | 'AI';
  sources?: number;
  at: string;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <Side mine={false}>
      <TextClassContext.Provider value="text-sm text-author-ai-fg">
        <View
          accessibilityLabel="SynapseDesk AI"
          accessibilityState={{ busy }}
          className="gap-2 rounded-lg border border-l-4 border-author-ai-border bg-author-ai-bg p-4"
        >
          <View className="flex-row flex-wrap items-center gap-2">
            <Badge>
              <Icon as={BotIcon} className="size-3 text-primary-foreground" />
              <Text>{label}</Text>
            </Badge>
            <Text className="text-xs font-medium">
              SynapseDesk AI
              {sources
                ? ` · from ${sources} ${sources === 1 ? 'source' : 'sources'}`
                : ''}
            </Text>
            <Text className="text-xs text-muted-foreground">
              · {clockTime(at)}
            </Text>
          </View>
          {children}
        </View>
      </TextClassContext.Provider>
    </Side>
  );
}

/** The footer copy per status and perspective. */
const FOOTER: Record<
  'DOC_MISSING' | 'REFUSED' | 'failed' | 'stopped',
  Record<Perspective, string>
> = {
  DOC_MISSING: {
    requester:
      'Not what you needed? A person from the support team can take over.',
    'requester-escalated':
      'The support team has your question and will reply here.',
    agent: 'No answer in the documents.',
  },
  REFUSED: {
    requester: 'You can rephrase your message, or ask a person to take over.',
    'requester-escalated':
      'You can rephrase your message. The support team will reply here too.',
    agent: 'Not answered: refused as written.',
  },
  failed: {
    requester:
      'The answer stopped before it finished. Ask again, or ask a person to take over.',
    'requester-escalated':
      'The answer stopped before it finished. The support team will reply here.',
    agent: 'The answer stopped before it finished.',
  },
  stopped: {
    requester: 'Answer stopped. Ask again, or ask a person to take over.',
    'requester-escalated': 'Answer stopped. The support team will reply here.',
    agent: 'Stopped by the requester.',
  },
};

function Footer({ icon, children }: { icon: LucideIcon; children: string }) {
  return (
    <View className="flex-row items-start gap-2">
      <Icon as={icon} className="mt-0.5 size-3.5" />
      <Text className="min-w-0 flex-1 text-xs">{children}</Text>
    </View>
  );
}

/** An answer's sources, numbered as its text cites them. */
function Citations({ citations }: { citations: DraftCitationResponseDto[] }) {
  return (
    <View className="gap-1">
      <Text className="text-xs font-medium">Sources</Text>
      <View className="flex-row flex-wrap gap-2">
        {citations.map((citation, index) => (
          <View
            key={citation.chunkId}
            className="max-w-full flex-row items-center gap-1 rounded-sm border border-author-ai-border px-1.5 py-0.5"
          >
            <Text className="font-mono text-xs">[{index + 1}]</Text>
            <Icon as={BookOpenIcon} className="size-3" />
            <Text numberOfLines={1} className="shrink font-mono text-xs">
              {citation.documentTitle}
              {citation.pageNumber !== null && `, p. ${citation.pageNumber}`}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

/** A stored AI message, with its sources or the footer its status needs. */
export function AiMessage({
  message,
  perspective,
  askAPerson,
  feedback,
  skipped,
}: {
  message: MessageResponseDto;
  perspective: Perspective;
  askAPerson?: ReactNode;
  skipped?: Skipped;
  /** Helpful?, under the sources. */
  feedback?: ReactNode;
}) {
  const status = message.answerStatus;
  const citations = message.citations ?? [];
  return (
    <AiFrame
      label={status === 'DOC_ANSWER' ? 'AI answer' : 'AI'}
      sources={status === 'DOC_ANSWER' ? citations.length : undefined}
      at={message.createdAt}
    >
      {message.redactedAt ? (
        <Removed />
      ) : (
        <Markdown>{message.content}</Markdown>
      )}
      {status === 'DOC_ANSWER' && citations.length > 0 && (
        <Citations citations={citations} />
      )}
      {!message.redactedAt && <SkippedNotice skipped={skipped} />}
      {!message.redactedAt && feedback}
      {status === 'DOC_MISSING' && (
        <Footer icon={SearchXIcon}>{FOOTER.DOC_MISSING[perspective]}</Footer>
      )}
      {status === 'REFUSED' && (
        <Footer icon={CircleAlertIcon}>{FOOTER.REFUSED[perspective]}</Footer>
      )}
      {askAPerson}
    </AiFrame>
  );
}

function Writing() {
  return (
    <View className="flex-row items-center gap-2">
      <ActivityIndicator size="small" />
      <Text className="text-xs">Writing an answer…</Text>
    </View>
  );
}

/** An answer this screen asked for, streaming in, or cut short. */
export function LiveAnswerEntry({
  answer,
  perspective,
  onStop,
  askAPerson,
  skipped,
}: {
  answer: LiveAnswer;
  perspective: Perspective;
  onStop: () => void;
  askAPerson?: ReactNode;
  skipped?: Skipped;
}) {
  const streaming = answer.state === 'streaming';
  return (
    <AiFrame label="AI" at={answer.startedAt} busy={streaming}>
      {answer.text !== '' && <Markdown>{answer.text}</Markdown>}
      <SkippedNotice skipped={skipped} />
      {streaming && (
        <View className="flex-row items-center justify-between gap-2">
          <Writing />
          <Button variant="outline" size="sm" onPress={onStop}>
            <Icon as={SquareIcon} className="size-4" />
            <Text>Stop</Text>
          </Button>
        </View>
      )}
      {answer.state === 'failed' && (
        <Footer icon={CircleAlertIcon}>{FOOTER.failed[perspective]}</Footer>
      )}
      {answer.state === 'stopped' && (
        <Footer icon={SquareIcon}>{FOOTER.stopped[perspective]}</Footer>
      )}
      {askAPerson}
    </AiFrame>
  );
}

/**
 * The first answer to a new conversation, being written: it lands as a stored
 * message, unstreamed, so all there is to show until then is that it's coming.
 */
export function AnsweringEntry({ at }: { at: string }) {
  return (
    <AiFrame label="AI" at={at} busy>
      <Writing />
    </AiFrame>
  );
}

/** A reply of mine on its way, or one that didn't go. */
export function PendingEntry({
  pending,
  onRetry,
  skipped,
}: {
  pending: PendingSend;
  onRetry: () => void;
  skipped?: Skipped;
}) {
  const failed = pending.state === 'failed';
  return (
    <Side mine>
      <View
        accessibilityLabel="You"
        className={cn(
          'gap-2 rounded-lg border border-border bg-card p-4',
          failed && 'border-destructive-border',
        )}
      >
        <Text selectable className="text-sm text-card-foreground">
          {pending.content}
        </Text>
        <SkippedNotice skipped={skipped} />
        <View className="flex-row items-center justify-end gap-2">
          {failed ? (
            <>
              <Text className="text-xs text-destructive">Not sent.</Text>
              <Button variant="outline" size="sm" onPress={onRetry}>
                <Icon as={RotateCwIcon} className="size-4" />
                <Text>Retry</Text>
              </Button>
            </>
          ) : (
            <Text className="text-xs text-muted-foreground">
              {pending.messageId ? 'Sent' : 'Sending…'}
            </Text>
          )}
        </View>
      </View>
    </Side>
  );
}

/** Something that happened to the ticket: centered, muted, no author. */
export function NoticeEntry({
  notice,
  perspective,
}: {
  notice: Notice;
  perspective: Perspective;
}) {
  const agent = perspective === 'agent';
  const text =
    notice.kind === 'escalated'
      ? agent
        ? 'Escalated to the support team.'
        : 'Escalated to the support team. A person will reply here.'
      : agent
        ? 'The assistant wasn’t available: the AI limit is reached.'
        : 'The assistant isn’t available right now.';
  return (
    <View className="flex-row justify-center">
      <View
        accessibilityLiveRegion="polite"
        className="max-w-full flex-row items-center gap-2 rounded-md bg-muted px-3 py-1.5"
      >
        <Icon
          as={notice.kind === 'escalated' ? UsersIcon : ZapOffIcon}
          className="size-3.5 text-muted-foreground"
        />
        <Text className="shrink text-xs text-muted-foreground">{text}</Text>
        <Time at={notice.at} />
      </View>
    </View>
  );
}
