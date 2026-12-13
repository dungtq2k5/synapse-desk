import { REALTIME_EVENTS } from '@synapsedesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { RealtimeProvider } from '@/components/realtime/realtime-provider';
import { stubApi } from '@/test/api';
import { lastSocket } from '@/test/socket';
import { useDocumentLive } from './use-document-live';

jest.mock('socket.io-client', () => jest.requireActual('@/test/socket'));

function setup() {
  stubApi({});
  document.body.innerHTML =
    '<div id="announcer-polite"></div><div id="announcer-assertive"></div>';
  const queryClient = new QueryClient();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const hook = renderHook(() => useDocumentLive(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <RealtimeProvider>{children}</RealtimeProvider>
      </QueryClientProvider>
    ),
  });
  const socket = lastSocket();
  act(() => socket.receive(REALTIME_EVENTS.connectionReady));
  const refreshes = () =>
    invalidate.mock.calls.filter(([filters]) =>
      filters?.predicate?.({ queryKey: ['/api/v1/documents'] } as never),
    ).length;
  return { ...hook, socket, refreshes };
}

const event = (documentId: string, title: string) => ({
  documentId,
  title,
  organizationId: 'o1',
});

describe('useDocumentLive', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('refreshes the list, tints the row for 3 seconds, and says a document is indexed', () => {
    const { result, socket, refreshes } = setup();
    const before = refreshes();

    act(() =>
      socket.receive(
        REALTIME_EVENTS.documentIndexed,
        event('d1', 'Leave policy'),
      ),
    );
    act(() => jest.advanceTimersByTime(50));

    expect(refreshes()).toBe(before + 1);
    expect([...result.current]).toEqual(['d1']);
    expect(document.getElementById('announcer-polite')!.textContent).toBe(
      'Leave policy is indexed and searchable now.',
    );

    act(() => jest.advanceTimersByTime(2_949));
    expect([...result.current]).toEqual(['d1']);
    act(() => jest.advanceTimersByTime(1));
    expect([...result.current]).toEqual([]);
  });

  it('says a failure assertively, and keeps the other rows tinted', () => {
    const { result, socket } = setup();

    act(() =>
      socket.receive(REALTIME_EVENTS.documentIndexed, event('d1', 'A')),
    );
    act(() => jest.advanceTimersByTime(1_000));
    act(() =>
      socket.receive(REALTIME_EVENTS.documentFailed, event('d2', 'Expenses')),
    );
    act(() => jest.advanceTimersByTime(50));

    expect([...result.current]).toEqual(['d1', 'd2']);
    expect(document.getElementById('announcer-assertive')!.textContent).toBe(
      'Expenses couldn’t be processed.',
    );
    act(() => jest.advanceTimersByTime(1_950));
    expect([...result.current]).toEqual(['d2']);
  });
});
