import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react-native';
import { REALTIME_EVENTS } from '@synapsedesk/contracts';
import { RealtimeProvider } from './realtime';

/** The socket's handlers by event, as the provider registers them. */
const mockHandlers = new Map<string, (frame?: unknown) => void>();
jest.mock('socket.io-client', () => ({
  io: () => ({
    on: (event: string, handler: (frame?: unknown) => void) =>
      mockHandlers.set(event, handler),
    connect: jest.fn(),
    disconnect: jest.fn(),
    removeAllListeners: jest.fn(),
    active: true,
  }),
}));
jest.mock('./auth', () => ({ useAuth: () => ({ check: jest.fn() }) }));

const COUNT = ['/api/v1/notifications/unread-count'];
const TICKETS = ['/api/v1/tickets'];

/** The provider in a fresh cache, with invalidation recorded. */
async function renderProvider() {
  const queryClient = new QueryClient();
  const invalidate = jest
    .spyOn(queryClient, 'invalidateQueries')
    .mockResolvedValue();
  await render(
    <QueryClientProvider client={queryClient}>
      <RealtimeProvider>{null}</RealtimeProvider>
    </QueryClientProvider>,
  );
  const keys = () =>
    invalidate.mock.calls.map(([filters]) => filters?.queryKey);
  return { invalidate, keys };
}

beforeEach(() => mockHandlers.clear());

describe('RealtimeProvider', () => {
  it.each([
    REALTIME_EVENTS.notificationNew,
    REALTIME_EVENTS.notificationUpdated,
  ])('refreshes the requests and the unread count on %s', async (event) => {
    const { keys } = await renderProvider();

    await act(() => mockHandlers.get(event)?.());
    expect(keys()).toEqual([TICKETS, COUNT]);
  });

  it.each([
    REALTIME_EVENTS.notificationRead,
    REALTIME_EVENTS.notificationUnreadCount,
  ])('refreshes the unread count alone on %s', async (event) => {
    const { keys } = await renderProvider();

    await act(() => mockHandlers.get(event)?.());
    expect(keys()).toEqual([COUNT]);
  });
});
