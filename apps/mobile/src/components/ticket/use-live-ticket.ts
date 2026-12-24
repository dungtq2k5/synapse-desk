import {
  messagesControllerCreateV1,
  ticketsControllerMarkReadV1,
} from '@synapsedesk/api-client';
import {
  AnswerStatus,
  CLIENT_EVENTS,
  REALTIME_EVENTS,
  type AiStreamAttachmentsSkippedPayload,
  type AiStreamChunkPayload,
  type AiStreamDonePayload,
  type AiStreamErrorPayload,
  type MessageSendAckPayload,
  type RealtimeFrame,
  type TicketDomainEvent,
  type TicketJoinedPayload,
  type TypingPayload,
  type AiStreamCancelAckPayload,
} from '@synapsedesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { randomUUID } from 'expo-crypto';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { AccessibilityInfo, AppState } from 'react-native';
import { useMarkTicketNotificationsRead } from '@/lib/notifications';
import { useRealtime, useRealtimeEvent } from '@/lib/realtime';
import {
  ACK_TIMEOUT_MS,
  EMPTY_LIVE_TICKET,
  liveTicket,
  skippedText,
  whenOverdue,
  type PendingSend,
  type Skipped,
} from '@synapsedesk/client-logic';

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
  const [live, dispatch] = useReducer(liveTicket, EMPTY_LIVE_TICKET);
  const { pending, typing } = live;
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

  // What was streaming can't reach this screen any more; the server stores it.
  useEffect(() => {
    if (!ready) {
      dispatch({ type: 'connection-lost', at: new Date().toISOString() });
    }
  }, [ready]);
  useEffect(
    () =>
      whenOverdue(live.answers, (streamId) =>
        dispatch({ type: 'answer-overdue', streamId }),
      ),
    [live.answers],
  );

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
      (frame: RealtimeFrame<TypingPayload>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        dispatch({
          type: 'typing',
          userId: data.userId,
          until: data.isTyping ? Date.now() + data.ttlMs : null,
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
      (frame: RealtimeFrame<TicketJoinedPayload>) => {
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
      () => dispatch({ type: 'typing-expired', now: Date.now() }),
      Math.max(0, Math.min(...expiries) - Date.now()) + 50,
    );
    return () => clearTimeout(timer);
  }, [typing]);

  const announceSkipped = useCallback((skipped: Skipped) => {
    if (skipped.names.length > 0)
      AccessibilityInfo.announceForAccessibility(skippedText(skipped));
  }, []);

  // Attached files the assistant won't read: said before the answer streams.
  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamAttachmentsSkipped,
    useCallback(
      (frame: RealtimeFrame<AiStreamAttachmentsSkippedPayload>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        dispatch({ type: 'answer-skipped-files', fileNames: data.fileNames });
        announceSkipped({ by: 'assistant', names: data.fileNames });
      },
      [ticketId, announceSkipped],
    ),
  );

  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamChunk,
    useCallback(
      (frame: RealtimeFrame<AiStreamChunkPayload>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        dispatch({
          type: 'answer-token',
          streamId: data.streamId,
          token: data.token,
          at: new Date().toISOString(),
        });
      },
      [ticketId],
    ),
  );
  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamDone,
    useCallback(
      (frame: RealtimeFrame<AiStreamDonePayload>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        dispatch({
          type: 'answer-done',
          streamId: data.streamId,
          messageId: data.messageId,
          status: data.status,
          at: new Date().toISOString(),
        });
        // At the cap there is no answer; the history brings that notice.
        if (data.status !== AnswerStatus.AT_CAP) {
          AccessibilityInfo.announceForAccessibility('The assistant answered.');
        }
        refetch({ messages: true, ticket: true });
      },
      [ticketId, refetch],
    ),
  );
  useRealtimeEvent(
    REALTIME_EVENTS.aiStreamError,
    useCallback(
      (frame: RealtimeFrame<AiStreamErrorPayload>) => {
        const data = frame.data;
        if (!data || data.ticketId !== ticketId) return;
        dispatch({
          type: 'answer-failed',
          streamId: data.streamId,
          at: new Date().toISOString(),
        });
      },
      [ticketId],
    ),
  );

  const deliver = useCallback(
    async (send: PendingSend) => {
      const stored = (answer: {
        messageId: string | undefined;
        skippedAttachments: string[];
        unstreamed: boolean;
        streamId?: string;
      }) => {
        dispatch({
          type: 'stored',
          clientMessageId: send.clientMessageId,
          at: new Date().toISOString(),
          ...answer,
        });
        announceSkipped({ by: 'send', names: answer.skippedAttachments });
      };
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
            })) as RealtimeFrame<MessageSendAckPayload>;
          // A refusal is the error envelope; the catch below shows the reply
          // as not sent, whatever the gateway said.
          if (!ack.success || !ack.data)
            throw new Error('message:send refused');
          stored({
            messageId: ack.data.messageId,
            skippedAttachments: ack.data.skippedAttachments,
            unstreamed: false,
            streamId: ack.data.streamId,
          });
        } else {
          const answer = await messagesControllerCreateV1(ticketId, {
            content: send.content,
            isInternalNote: false,
            invokeAi,
            attachments: send.attachments,
            clientMessageId: send.clientMessageId,
          });
          stored({
            messageId: answer.data?.message.id,
            skippedAttachments: answer.data?.skippedAttachments ?? [],
            unstreamed: invokeAi,
          });
        }
        refetch({ messages: true });
      } catch {
        dispatch({ type: 'not-sent', clientMessageId: send.clientMessageId });
        AccessibilityInfo.announceForAccessibility('Your reply wasn’t sent.');
      }
    },
    [socket, ready, ticketId, invokeAi, refetch, announceSkipped],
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
      dispatch({ type: 'sent', send: item });
      void deliver(item);
    },
    [deliver],
  );

  /**
   * Sends a failed reply again under the same id, over the socket or REST. If
   * the first one was stored after all, the server answers with that message
   * and stores no second.
   */
  const retry = useCallback(
    (clientMessageId: string) => {
      const item = pending.find(
        (sent) => sent.clientMessageId === clientMessageId,
      );
      if (!item) return;
      dispatch({ type: 'retried', clientMessageId });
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
        .then((ack: RealtimeFrame<AiStreamCancelAckPayload>) => {
          if (ack.data?.canceled) {
            dispatch({
              type: 'answer-stopped',
              streamId,
              at: new Date().toISOString(),
            });
          }
        })
        .catch(() => undefined);
    },
    [socket],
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
    answers: live.answers,
    notices: live.notices,
    skipped: live.skipped,
    typingUserIds: Object.keys(typing),
    send,
    retry,
    stop,
    signalTyping,
    refetch,
  };
}
