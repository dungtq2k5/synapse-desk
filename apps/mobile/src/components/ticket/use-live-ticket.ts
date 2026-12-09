import {
  messagesControllerCreateV1,
  ticketsControllerMarkReadV1,
} from '@synapsedesk/api-client';
import {
  AnswerStatus,
  CLIENT_EVENTS,
  REALTIME_EVENTS,
  type TicketDomainEvent,
} from '@synapsedesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { randomUUID } from 'expo-crypto';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, AppState } from 'react-native';
import { useMarkTicketNotificationsRead } from '@/lib/notifications';
import { useRealtime, useRealtimeEvent } from '@/lib/realtime';
import type {
  LiveAnswer,
  Notice,
  PendingSend,
} from '@synapsedesk/client-logic';
import { skippedText, type Skipped } from './entries';

/** The gateway's own frames (typing, the answer stream, acks) come wrapped. */
type Frame<T> = { success: boolean; message: string; data: T | null };
type TypingData = {
  ticketId: string;
  userId: string;
  isTyping: boolean;
  ttlMs: number;
};
type ChunkData = { streamId: string; ticketId: string; token: string };
type DoneData = {
  streamId: string;
  ticketId: string;
  messageId: string | null;
  status: AnswerStatus;
};
type StreamIdData = { streamId: string; ticketId: string };
type SkippedData = { ticketId: string; fileNames: string[] };
type SendAck = {
  messageId: string;
  streamId: string | null;
  skippedAttachments: string[];
};

const ACK_TIMEOUT_MS = 10_000;

/**
 * One ticket, live: its room joined while open, a reply that asks the AI sent
 * over the socket (so the answer streams back to it), and the thread
 * refetched when the room says something changed. What isn't stored (a reply
 * still sending, an answer still streaming, the AI-unavailable notice) lives
 * here, for this screen.
 */
export function useLiveTicket(
  ticketId: string,
  { invokeAi }: { invokeAi: boolean },
) {
  const { socket, ready } = useRealtime();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<PendingSend[]>([]);
  const [answers, setAnswers] = useState<LiveAnswer[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [typing, setTyping] = useState<Record<string, number>>({});
  // Files a message went without, by the message's id (or a live answer's
  // stream id until it's stored). Only this screen knows: nothing stores them.
  const [skipped, setSkipped] = useState<Record<string, Skipped>>({});
  const streamingNow = useRef<string | null>(null);
  const skippedEarly = useRef<string[] | null>(null);
  // Whether the person is typing now, whether or not the signal could be sent.
  const typingNow = useRef(false);

  const refetch = useCallback(
    (what: { messages?: boolean; ticket?: boolean }) => {
      if (what.messages) {
        void queryClient.invalidateQueries({
          queryKey: [`/api/v1/tickets/${ticketId}/messages`],
        });
      }
      if (what.ticket) {
        void queryClient.invalidateQueries({
          queryKey: [`/api/v1/tickets/${ticketId}`],
        });
        void queryClient.invalidateQueries({
          queryKey: [`/api/v1/tickets/${ticketId}/history`],
        });
      }
    },
    [queryClient, ticketId],
  );

  // The ticket read, and its notifications with it: it's on screen. The lists
  // show the new count. An unread notification would also take in the next
  // reply as a grouped one, which pushes nothing, so the phone would stay
  // silent for it.
  const markNotificationsRead = useMarkTicketNotificationsRead();
  const markRead = useCallback(() => {
    void ticketsControllerMarkReadV1(ticketId, {})
      .then(() =>
        queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] }),
      )
      .catch(() => undefined);
    markNotificationsRead(ticketId);
  }, [queryClient, ticketId, markNotificationsRead]);

  // Read when opened, and again when the app comes back to the front.
  useEffect(() => {
    markRead();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') markRead();
    });
    return () => subscription.remove();
  }, [markRead]);

  // The room, joined once the server says the socket may talk, and again
  // after every reconnect.
  useEffect(() => {
    if (!socket || !ready) return;
    socket.emit(CLIENT_EVENTS.ticketJoin, { ticketId });
    return () => {
      socket.emit(CLIENT_EVENTS.ticketLeave, { ticketId });
    };
  }, [socket, ready, ticketId]);

  const onMessage = useCallback(
    (event: TicketDomainEvent) => {
      if (event.ticketId !== ticketId) return;
      refetch({ messages: true });
      // Only while it's seen: an app in the background catches up when shown.
      if (
        event.pattern === 'ticket.message_created' &&
        AppState.currentState === 'active'
      ) {
        markRead();
      }
    },
    [ticketId, refetch, markRead],
  );
  useRealtimeEvent(REALTIME_EVENTS.messageNew, onMessage);
  useRealtimeEvent(REALTIME_EVENTS.messageUpdated, onMessage);
  useRealtimeEvent(REALTIME_EVENTS.messageDeleted, onMessage);
  useRealtimeEvent(
    REALTIME_EVENTS.ticketUpdated,
    useCallback(
      (event: TicketDomainEvent) => {
        if (event.ticketId === ticketId) refetch({ ticket: true });
      },
      [ticketId, refetch],
    ),
  );

  useRealtimeEvent(
    REALTIME_EVENTS.typing,
    useCallback(
      (frame: Frame<TypingData>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        setTyping((current) => {
          const next = { ...current };
          if (data.isTyping) next[data.userId] = Date.now() + data.ttlMs;
          else delete next[data.userId];
          return next;
        });
      },
      [ticketId],
    ),
  );
  // Whatever was said before the room was joined reached nobody here: once
  // it is, read the thread and the ticket again (an opening answer can be
  // stored before the screen joins), and say "typing" again if the person
  // still is.
  useRealtimeEvent(
    REALTIME_EVENTS.ticketJoined,
    useCallback(
      (frame: Frame<{ ticketId: string }>) => {
        if (frame.data?.ticketId !== ticketId) return;
        refetch({ messages: true, ticket: true });
        if (typingNow.current) {
          socket?.emit(CLIENT_EVENTS.typingStart, { ticketId });
        }
      },
      [socket, ticketId, refetch],
    ),
  );

  // The client expires typing: a closed app never sends `typing:stop`.
  useEffect(() => {
    const expiries = Object.values(typing);
    if (expiries.length === 0) return;
    const timer = setTimeout(
      () =>
        setTyping((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([, until]) => until > Date.now()),
          ),
        ),
      Math.max(0, Math.min(...expiries) - Date.now()) + 50,
    );
    return () => clearTimeout(timer);
  }, [typing]);

  const noteSkipped = useCallback((id: string, value: Skipped) => {
    if (value.names.length === 0) return;
    setSkipped((current) => ({ ...current, [id]: value }));
    AccessibilityInfo.announceForAccessibility(skippedText(value));
  }, []);

  const upsertAnswer = useCallback(
    (streamId: string, change: (answer: LiveAnswer) => LiveAnswer) => {
      streamingNow.current = streamId;
      // Skipped files named before this screen knew the stream's id.
      if (skippedEarly.current) {
        noteSkipped(streamId, { by: 'assistant', names: skippedEarly.current });
        skippedEarly.current = null;
      }
      setAnswers((current) => {
        const found = current.find((answer) => answer.streamId === streamId);
        const base: LiveAnswer = found ?? {
          streamId,
          text: '',
          startedAt: new Date().toISOString(),
          state: 'streaming',
        };
        const next = change(base);
        return found
          ? current.map((answer) =>
              answer.streamId === streamId ? next : answer,
            )
          : [...current, next];
      });
    },
    [noteSkipped],
  );

  // Attached files the assistant won't read: said before the answer streams.
  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamAttachmentsSkipped,
    useCallback(
      (frame: Frame<SkippedData>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        if (streamingNow.current) {
          noteSkipped(streamingNow.current, {
            by: 'assistant',
            names: data.fileNames,
          });
        } else {
          skippedEarly.current = data.fileNames;
        }
      },
      [ticketId, noteSkipped],
    ),
  );

  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamChunk,
    useCallback(
      (frame: Frame<ChunkData>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        upsertAnswer(data.streamId, (answer) =>
          answer.state === 'streaming'
            ? { ...answer, text: answer.text + data.token }
            : answer,
        );
      },
      [ticketId, upsertAnswer],
    ),
  );
  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamDone,
    useCallback(
      (frame: Frame<DoneData>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        upsertAnswer(data.streamId, (answer) => ({
          ...answer,
          state: 'done',
          messageId: data.messageId ?? undefined,
        }));
        streamingNow.current = null;
        const messageId = data.messageId;
        if (messageId) {
          setSkipped((current) =>
            current[data.streamId]
              ? { ...current, [messageId]: current[data.streamId] }
              : current,
          );
        }
        if (data.status === AnswerStatus.AT_CAP) {
          // Nothing is stored; the ticket escalated itself, and the history
          // brings that notice.
          setNotices((current) => [
            ...current,
            {
              kind: 'ai-unavailable',
              at: new Date().toISOString(),
              id: data.streamId,
            },
          ]);
        }
        refetch({ messages: true, ticket: true });
      },
      [ticketId, upsertAnswer, refetch],
    ),
  );
  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamError,
    useCallback(
      (frame: Frame<StreamIdData>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        upsertAnswer(data.streamId, (answer) => ({
          ...answer,
          state: 'failed',
        }));
      },
      [ticketId, upsertAnswer],
    ),
  );

  const deliver = useCallback(
    async (send: PendingSend) => {
      const settle = (change: Partial<PendingSend>) =>
        setPending((current) =>
          current.map((item) =>
            item.clientMessageId === send.clientMessageId
              ? { ...item, ...change }
              : item,
          ),
        );
      try {
        // Over the socket only when the reply asks for an answer: the stream
        // comes back on the socket that sent it. Everything else is REST.
        if (invokeAi && socket && ready) {
          const ack = (await socket
            .timeout(ACK_TIMEOUT_MS)
            .emitWithAck(CLIENT_EVENTS.messageSend, {
              ticketId,
              content: send.content,
              clientMessageId: send.clientMessageId,
              isInternalNote: false,
              invokeAi: true,
              attachments: send.attachments,
            })) as Frame<SendAck>;
          // A refusal is the error envelope; the catch below shows the reply
          // as not sent, whatever the gateway said.
          if (!ack.success || !ack.data)
            throw new Error('message:send refused');
          settle({ messageId: ack.data.messageId });
          noteSkipped(ack.data.messageId, {
            by: 'send',
            names: ack.data.skippedAttachments,
          });
          if (ack.data.streamId)
            upsertAnswer(ack.data.streamId, (answer) => answer);
        } else {
          const answer = await messagesControllerCreateV1(ticketId, {
            content: send.content,
            isInternalNote: false,
            invokeAi,
            attachments: send.attachments,
          });
          settle({ messageId: answer.data?.message.id });
          if (answer.data) {
            noteSkipped(answer.data.message.id, {
              by: 'send',
              names: answer.data.skippedAttachments,
            });
          }
        }
        refetch({ messages: true });
      } catch {
        settle({ state: 'failed' });
      }
    },
    [socket, ready, ticketId, invokeAi, upsertAnswer, refetch, noteSkipped],
  );

  const send = useCallback(
    (content: string, attachments: PendingSend['attachments'] = []) => {
      const item: PendingSend = {
        clientMessageId: randomUUID(),
        content,
        isInternalNote: false,
        createdAt: new Date().toISOString(),
        state: 'sending',
        attachments: attachments.length > 0 ? attachments : undefined,
      };
      setPending((current) => [...current, item]);
      void deliver(item);
    },
    [deliver],
  );

  /** Sends a failed reply again, with its id, so the server can't keep two. */
  const retry = useCallback(
    (clientMessageId: string) => {
      const item = pending.find(
        (sent) => sent.clientMessageId === clientMessageId,
      );
      if (!item) return;
      setPending((current) =>
        current.map((sent) =>
          sent.clientMessageId === clientMessageId
            ? { ...sent, state: 'sending' }
            : sent,
        ),
      );
      void deliver({ ...item, state: 'sending' });
    },
    [pending, deliver],
  );

  const stop = useCallback(
    (streamId: string) => {
      if (!socket) return;
      void socket
        .timeout(ACK_TIMEOUT_MS)
        .emitWithAck(CLIENT_EVENTS.aiStreamCancel, { streamId })
        .then((ack: Frame<{ cancelled: boolean }>) => {
          if (ack.data?.cancelled) {
            upsertAnswer(streamId, (answer) => ({
              ...answer,
              state: 'stopped',
            }));
          }
        })
        .catch(() => undefined);
    },
    [socket, upsertAnswer],
  );

  const signalTyping = useCallback(
    (isTyping: boolean) => {
      typingNow.current = isTyping;
      if (!socket || !ready) return;
      socket.emit(
        isTyping ? CLIENT_EVENTS.typingStart : CLIENT_EVENTS.typingStop,
        { ticketId },
      );
    },
    [socket, ready, ticketId],
  );

  return {
    pending,
    answers,
    notices,
    typingUserIds: Object.keys(typing),
    skipped,
    send,
    retry,
    stop,
    signalTyping,
    refetch,
  };
}
