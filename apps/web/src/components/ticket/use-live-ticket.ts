'use client';

import {
  messagesControllerCreateV1,
  ticketsControllerMarkReadV1,
} from '@synapsedesk/api-client';
import {
  CLIENT_EVENTS,
  REALTIME_EVENTS,
  type TicketDomainEvent,
  type TicketViewer,
  type TicketViewersPayload,
  type RealtimeFrame,
  type TypingPayload,
  type TicketJoinedPayload,
  type AiStreamAttachmentsSkippedPayload,
  type AiStreamChunkPayload,
  type AiStreamDonePayload,
  type AiStreamErrorPayload,
  type MessageSendAckPayload,
  AnswerStatus,
  type AiStreamCancelAckPayload,
} from '@synapsedesk/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  useRealtime,
  useRealtimeEvent,
} from '@/components/realtime/realtime-provider';
import { useNotificationActions } from '@/components/notifications/store';
import {
  ACK_TIMEOUT_MS,
  EMPTY_LIVE_TICKET,
  liveTicket,
  skippedText,
  whenOverdue,
  type PendingSend,
  type Skipped,
} from '@synapsedesk/client-logic';
import { announce } from '@/lib/toast';

/**
 * One ticket, live: its room joined while open, a reply that asks the AI sent
 * over the socket (so the answer streams back to it), and the thread
 * refetched when the room says something changed. What isn't stored (a reply still
 * sending, an answer still streaming, the AI-unavailable notice) lives here,
 * for this tab.
 */
export function useLiveTicket(
  ticketId: string,
  { invokeAi }: { invokeAi: boolean },
) {
  const { socket, ready } = useRealtime();
  const queryClient = useQueryClient();
  const [live, dispatch] = useReducer(liveTicket, EMPTY_LIVE_TICKET);
  const { pending, typing } = live;
  const [viewers, setViewers] = useState<TicketViewer[]>([]);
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
        void queryClient.invalidateQueries({
          queryKey: [`/api/v1/tickets/${ticketId}/assignments`],
        });
      }
    },
    [queryClient, ticketId],
  );

  const { markTicketRead } = useNotificationActions();
  // The ticket read, and everything the bell says about it: it's on screen.
  const markRead = useCallback(() => {
    markTicketRead(ticketId);
    void ticketsControllerMarkReadV1(ticketId, {})
      .then(() =>
        queryClient.invalidateQueries({ queryKey: ['/api/v1/tickets'] }),
      )
      .catch(() => undefined);
  }, [queryClient, ticketId, markTicketRead]);

  // Read when opened, and again when the tab comes back into view.
  useEffect(() => {
    markRead();
    const onShow = () => {
      if (document.visibilityState === 'visible') markRead();
    };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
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

  // What was streaming can't reach this tab any more; the server stores it.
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
      // Only while it's seen: a hidden tab catches up when it's shown.
      if (
        event.pattern === 'ticket.message_created' &&
        document.visibilityState === 'visible'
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
  // stored before the page joins), and say "typing" again if the person
  // still is, rather than at their next keystroke.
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
  // Agents only: the gateway sends the list to the ticket's internal room.
  useRealtimeEvent(
    REALTIME_EVENTS.ticketViewers,
    useCallback(
      (frame: RealtimeFrame<TicketViewersPayload>) => {
        if (frame.data?.ticketId === ticketId) setViewers(frame.data.viewers);
      },
      [ticketId],
    ),
  );

  // The client expires typing: a closed tab never sends `typing:stop`.
  useEffect(() => {
    const expiries = Object.values(typing);
    if (expiries.length === 0) return;
    const timer = globalThis.setTimeout(
      () => dispatch({ type: 'typing-expired', now: Date.now() }),
      Math.max(0, Math.min(...expiries) - Date.now()) + 50,
    );
    return () => globalThis.clearTimeout(timer);
  }, [typing]);

  const announceSkipped = useCallback((skipped: Skipped) => {
    if (skipped.names.length > 0) announce(skippedText(skipped));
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
          announce('The assistant answered.');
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
      const askAi = invokeAi && !send.isInternalNote;
      try {
        // Over the socket only when the reply asks for an answer: the stream
        // comes back on the socket that sent it. Everything else is REST,
        // which also lets any agent post (the socket admits only the author
        // and the current assignee).
        if (askAi && socket && ready) {
          const ack = (await socket
            .timeout(ACK_TIMEOUT_MS)
            .emitWithAck(CLIENT_EVENTS.messageSend, {
              ticketId,
              content: send.content,
              clientMessageId: send.clientMessageId,
              isInternalNote: send.isInternalNote,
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
            isInternalNote: send.isInternalNote,
            invokeAi: askAi,
            attachments: send.attachments,
            generatedFromId: send.generatedFromId ?? undefined,
            clientMessageId: send.clientMessageId,
          });
          stored({
            messageId: answer.data?.message.id,
            skippedAttachments: answer.data?.skippedAttachments ?? [],
            unstreamed: askAi,
          });
        }
        refetch({ messages: true });
      } catch {
        dispatch({
          type: 'not-sent',
          clientMessageId: send.clientMessageId,
        });
        announce('Your reply wasn’t sent.', 'assertive');
      }
    },
    [socket, ready, ticketId, invokeAi, refetch, announceSkipped],
  );

  const send = useCallback(
    (
      content: string,
      isInternalNote: boolean,
      extras?: Pick<PendingSend, 'attachments' | 'generatedFromId'>,
    ) => {
      const item: PendingSend = {
        clientMessageId: crypto.randomUUID(),
        content,
        isInternalNote,
        createdAt: new Date().toISOString(),
        state: 'sending',
        attachments: extras?.attachments?.length
          ? extras.attachments
          : undefined,
        generatedFromId: extras?.generatedFromId ?? undefined,
      };
      dispatch({ type: 'sent', send: item });
      void deliver(item);
    },
    [deliver],
  );

  /** Sends a failed reply again, with its id, so the server can't keep two. */
  const retry = useCallback(
    (clientMessageId: string) => {
      const item = pending.find(
        (send) => send.clientMessageId === clientMessageId,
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
    viewers,
    send,
    retry,
    stop,
    signalTyping,
    refetch,
  };
}
