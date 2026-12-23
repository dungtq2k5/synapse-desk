import {
  messagesControllerCreateV1,
  notificationsControllerMarkManyReadV1,
  ticketsControllerMarkReadV1,
} from '@synapsedesk/api-client';
import { CLIENT_EVENTS, REALTIME_EVENTS } from '@synapsedesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { AccessibilityInfo } from 'react-native';
import { useLiveTicket } from './use-live-ticket';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  messagesControllerCreateV1: jest.fn(),
  notificationsControllerMarkManyReadV1: jest.fn(),
  ticketsControllerMarkReadV1: jest.fn(),
}));

let mockId = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `uuid-${++mockId}` }));

const mockHandlers = new Map<string, (frame: unknown) => void>();
const mockAck = jest.fn();
const mockSocket = {
  emit: jest.fn(),
  timeout: () => ({ emitWithAck: mockAck }),
};
jest.mock('@/lib/realtime', () => ({
  useRealtime: () => ({ socket: mockSocket, ready: true, lost: false }),
  useRealtimeEvent: (event: string, handler: (frame: unknown) => void) => {
    mockHandlers.set(event, handler);
  },
}));

const create = jest.mocked(messagesControllerCreateV1);
/** What a screen reader was told, in order. */
const announced = () =>
  jest
    .mocked(AccessibilityInfo.announceForAccessibility)
    .mock.calls.map(([text]) => text);
const frame = (data: object) => ({ success: true, message: 'ok', data });
const server = (event: string, data: object) =>
  act(() => mockHandlers.get(event)?.(frame(data)));

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHandlers.clear();
  mockId = 0;
  jest
    .spyOn(AccessibilityInfo, 'announceForAccessibility')
    .mockImplementation(() => undefined);
  jest.mocked(ticketsControllerMarkReadV1).mockResolvedValue({} as never);
  jest
    .mocked(notificationsControllerMarkManyReadV1)
    .mockResolvedValue({} as never);
});

describe('useLiveTicket', () => {
  it('joins the room once ready, marks it and its notifications read, and leaves on the way out', async () => {
    const { unmount } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: false }),
      { wrapper },
    );

    expect(mockSocket.emit).toHaveBeenCalledWith(CLIENT_EVENTS.ticketJoin, {
      ticketId: 't1',
    });
    expect(ticketsControllerMarkReadV1).toHaveBeenCalledWith('t1', {});
    // Its notifications too: an unread one would take in the next reply,
    // grouped, and push nothing for it.
    expect(notificationsControllerMarkManyReadV1).toHaveBeenCalledWith({
      resourceType: 'TICKET',
      resourceId: 't1',
    });
    await unmount();
    expect(mockSocket.emit).toHaveBeenCalledWith(CLIENT_EVENTS.ticketLeave, {
      ticketId: 't1',
    });
  });

  it('asks the AI over the socket, and streams the answer it starts', async () => {
    mockAck.mockResolvedValue(
      frame({ messageId: 'm1', streamId: 's1', skippedAttachments: [] }),
    );
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: true }),
      { wrapper },
    );

    await act(() => result.current.send('When does it reset?'));
    expect(mockAck).toHaveBeenCalledWith(CLIENT_EVENTS.messageSend, {
      ticketId: 't1',
      content: 'When does it reset?',
      clientMessageId: 'uuid-1',
      isInternalNote: false,
      invokeAi: true,
    });
    await waitFor(() =>
      expect(result.current.pending[0]?.messageId).toBe('m1'),
    );
    expect(create).not.toHaveBeenCalled();
    // Its answer streams here, so nothing needs to look for it.
    expect(result.current.pending[0]?.unstreamed).toBe(false);
    // Shown as being written before its first word.
    expect(result.current.answers).toEqual([
      expect.objectContaining({ streamId: 's1', text: '', state: 'streaming' }),
    ]);

    await server(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 's1',
      ticketId: 't1',
      token: 'On 1 ',
    });
    await server(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 's1',
      ticketId: 't1',
      token: 'January.',
    });
    expect(result.current.answers).toEqual([
      expect.objectContaining({
        streamId: 's1',
        text: 'On 1 January.',
        state: 'streaming',
      }),
    ]);

    await server(REALTIME_EVENTS.aiStreamDone, {
      streamId: 's1',
      ticketId: 't1',
      messageId: 'm2',
      status: 'DOC_ANSWER',
    });
    expect(result.current.answers[0]).toMatchObject({
      state: 'done',
      messageId: 'm2',
    });
  });

  it('sends over REST when the reply asks for no answer', async () => {
    create.mockResolvedValue({ data: { message: { id: 'm1' } } } as never);
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: false }),
      { wrapper },
    );

    await act(() => result.current.send('Thanks'));
    expect(create).toHaveBeenCalledWith('t1', {
      content: 'Thanks',
      isInternalNote: false,
      invokeAi: false,
      clientMessageId: 'uuid-1',
    });
    expect(mockAck).not.toHaveBeenCalled();
  });

  it('shows a refused reply as not sent, and retries it under the same id', async () => {
    mockAck.mockResolvedValueOnce({
      success: false,
      message: 'no',
      data: null,
    });
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: true }),
      { wrapper },
    );

    await act(() => result.current.send('Hello'));
    await waitFor(() =>
      expect(result.current.pending[0]?.state).toBe('failed'),
    );

    mockAck.mockResolvedValueOnce(
      frame({ messageId: 'm1', streamId: null, skippedAttachments: [] }),
    );
    await act(() => result.current.retry('uuid-1'));
    expect(mockAck).toHaveBeenLastCalledWith(
      CLIENT_EVENTS.messageSend,
      expect.objectContaining({ clientMessageId: 'uuid-1' }),
    );
    await waitFor(() =>
      expect(result.current.pending[0]).toMatchObject({
        state: 'sending',
        messageId: 'm1',
      }),
    );
  });

  it('retries over REST under the same id', async () => {
    create.mockRejectedValueOnce(new Error('No answer'));
    let answer: (value: object) => void = () => undefined;
    create.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }) as never,
    );
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: false }),
      { wrapper },
    );

    await act(() => result.current.send('Thanks'));
    await waitFor(() =>
      expect(result.current.pending[0]?.state).toBe('failed'),
    );
    await act(() => result.current.retry('uuid-1'));
    expect(result.current.pending[0]?.state).toBe('sending');
    await act(() => answer({ data: { message: { id: 'm1' } } }));
    await waitFor(() =>
      expect(result.current.pending[0]?.messageId).toBe('m1'),
    );
    // Both posts carry it, so the server can answer the second with the first.
    expect(create.mock.calls.map(([, body]) => body.clientMessageId)).toEqual([
      'uuid-1',
      'uuid-1',
    ]);
  });

  it('says the assistant is unavailable when the answer stopped at the cap', async () => {
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: true }),
      { wrapper },
    );

    await server(REALTIME_EVENTS.aiStreamDone, {
      streamId: 's1',
      ticketId: 't1',
      messageId: null,
      status: 'AT_CAP',
    });
    expect(result.current.notices).toEqual([
      expect.objectContaining({ kind: 'ai-unavailable', id: 's1' }),
    ]);
  });

  it('tells a screen reader that the assistant answered, but not when it stopped at the cap', async () => {
    await renderHook(() => useLiveTicket('t1', { invokeAi: true }), {
      wrapper,
    });
    const done = (streamId: string, status: string) =>
      server(REALTIME_EVENTS.aiStreamDone, {
        streamId,
        ticketId: 't1',
        messageId: null,
        status,
      });
    await done('s1', 'AT_CAP');
    expect(announced()).toEqual([]);
    await done('s2', 'DOC_ANSWER');
    expect(announced()).toEqual(['The assistant answered.']);
  });

  it('tells a screen reader that a reply wasn’t sent', async () => {
    create.mockRejectedValueOnce(new Error('No answer'));
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: false }),
      { wrapper },
    );
    await act(() => result.current.send('Thanks'));
    expect(announced()).toEqual(['Your reply wasn’t sent.']);
  });

  it('ignores another ticket’s stream', async () => {
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: true }),
      { wrapper },
    );

    await server(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 's9',
      ticketId: 't2',
      token: 'Not yours',
    });
    expect(result.current.answers).toEqual([]);
  });

  it('sends a reply’s files, and notes the ones it couldn’t attach', async () => {
    const files = [{ objectPath: 'm/receipt.pdf', fileName: 'receipt.pdf' }];
    mockAck.mockResolvedValue(
      frame({ messageId: 'm1', streamId: null, skippedAttachments: [] }),
    );
    const asking = await renderHook(
      () => useLiveTicket('t1', { invokeAi: true }),
      { wrapper },
    );
    await act(() => asking.result.current.send('Here it is', files));
    expect(mockAck).toHaveBeenCalledWith(
      CLIENT_EVENTS.messageSend,
      expect.objectContaining({ attachments: files }),
    );

    create.mockResolvedValue({
      data: { message: { id: 'm2' }, skippedAttachments: ['receipt.pdf'] },
    } as never);
    const telling = await renderHook(
      () => useLiveTicket('t1', { invokeAi: false }),
      { wrapper },
    );
    await act(() => telling.result.current.send('Here it is', files));
    expect(create).toHaveBeenCalledWith('t1', {
      content: 'Here it is',
      isInternalNote: false,
      invokeAi: false,
      attachments: files,
      clientMessageId: 'uuid-2',
    });
    await waitFor(() =>
      expect(telling.result.current.skipped).toEqual({
        m2: { by: 'send', names: ['receipt.pdf'] },
      }),
    );
    expect(announced()).toEqual([
      'We couldn’t attach receipt.pdf, so the answer doesn’t use it. You can attach it again below.',
    ]);
  });

  it('shows who is typing, until they stop or their signal expires', async () => {
    jest.useFakeTimers();
    try {
      const { result } = await renderHook(
        () => useLiveTicket('t1', { invokeAi: false }),
        { wrapper },
      );
      const typing = (userId: string, isTyping: boolean) =>
        server(REALTIME_EVENTS.typing, {
          ticketId: 't1',
          userId,
          isTyping,
          ttlMs: 5_000,
        });
      await typing('u2', true);
      await typing('u3', true);
      expect(result.current.typingUserIds).toEqual(['u2', 'u3']);

      await typing('u2', false);
      expect(result.current.typingUserIds).toEqual(['u3']);
      await act(() => jest.advanceTimersByTime(5_100));
      expect(result.current.typingUserIds).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves an answer streaming when the server didn’t stop it', async () => {
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: true }),
      { wrapper },
    );
    await server(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 's1',
      ticketId: 't1',
      token: 'On ',
    });
    mockAck.mockResolvedValue(frame({ canceled: false }));
    await act(() => result.current.stop('s1'));
    expect(result.current.answers[0]?.state).toBe('streaming');
  });

  it('names the files the assistant couldn’t read on its answer, stored or not', async () => {
    const { result } = await renderHook(
      () => useLiveTicket('t1', { invokeAi: true }),
      { wrapper },
    );
    // Said before the stream's first word.
    await server(REALTIME_EVENTS.aiStreamAttachmentsSkipped, {
      ticketId: 't1',
      fileNames: ['invoice.heic'],
    });
    expect(announced()).toEqual([
      'The assistant couldn’t read invoice.heic; the support team can still see it.',
    ]);
    await server(REALTIME_EVENTS.aiStreamChunk, {
      streamId: 's1',
      ticketId: 't1',
      token: 'Yes.',
    });
    expect(result.current.skipped.s1).toEqual({
      by: 'assistant',
      names: ['invoice.heic'],
    });

    await server(REALTIME_EVENTS.aiStreamDone, {
      streamId: 's1',
      ticketId: 't1',
      messageId: 'm9',
      status: 'DOC_ANSWER',
    });
    expect(result.current.skipped.m9).toEqual({
      by: 'assistant',
      names: ['invoice.heic'],
    });
  });

  it.each(['stopped', 'failed'] as const)(
    'names files on the next answer, not on one that was %s',
    async (ended) => {
      const { result } = await renderHook(
        () => useLiveTicket('t1', { invokeAi: true }),
        { wrapper },
      );
      await server(REALTIME_EVENTS.aiStreamChunk, {
        streamId: 's1',
        ticketId: 't1',
        token: 'On ',
      });
      if (ended === 'stopped') {
        mockAck.mockResolvedValue(frame({ canceled: true }));
        await act(() => result.current.stop('s1'));
      } else {
        await server(REALTIME_EVENTS.aiStreamError, {
          streamId: 's1',
          ticketId: 't1',
        });
      }
      await waitFor(() => expect(result.current.answers[0]?.state).toBe(ended));

      await server(REALTIME_EVENTS.aiStreamAttachmentsSkipped, {
        ticketId: 't1',
        fileNames: ['invoice.heic'],
      });
      await server(REALTIME_EVENTS.aiStreamChunk, {
        streamId: 's2',
        ticketId: 't1',
        token: 'Yes.',
      });
      expect(result.current.skipped).toEqual({
        s2: { by: 'assistant', names: ['invoice.heic'] },
      });
    },
  );
});
