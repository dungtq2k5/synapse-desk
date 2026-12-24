import { fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';
import { AppHeader } from './app-header';

jest.mock('expo-router', () => ({
  router: { back: jest.fn(), canGoBack: jest.fn(), navigate: jest.fn() },
}));
let mockLost = false;
jest.mock('@/lib/realtime', () => ({
  useRealtime: () => ({ socket: null, ready: false, lost: mockLost }),
}));

const REQUESTS = { label: 'My requests', href: '/requests' } as const;

beforeEach(() => {
  jest.clearAllMocks();
  mockLost = false;
});

describe('AppHeader', () => {
  it('names a top-level screen alone, with no way back', async () => {
    await render(<AppHeader page="Ask" />);

    expect(screen.getByRole('heading', { name: 'Ask' })).toBeOnTheScreen();
    expect(screen.queryByLabelText('Back')).toBeNull();
  });

  it('goes back from a pushed screen', async () => {
    jest.mocked(router.canGoBack).mockReturnValue(true);
    await render(<AppHeader trail={REQUESTS} page="#1042" />);

    await fireEvent.press(screen.getByLabelText('Back'));
    expect(router.back).toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('goes to where it belongs when there’s nothing to go back to (a tapped notification)', async () => {
    jest.mocked(router.canGoBack).mockReturnValue(false);
    await render(<AppHeader trail={REQUESTS} page="#1042" />);

    await fireEvent.press(screen.getByLabelText('Back'));
    expect(router.back).not.toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledWith('/requests');
  });

  it('says live updates paused in a banner while the socket reconnects', async () => {
    mockLost = true;
    await render(<AppHeader page="Ask" />);

    expect(screen.getByText('Live updates paused')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Reconnecting… New messages will appear when you’re back online.',
      ),
    ).toBeOnTheScreen();
    // The provider announces it, once: every screen draws this banner.
    const banner = screen.getByTestId('live-paused');
    expect(banner).not.toHaveProp('accessibilityLiveRegion');
    expect(banner).not.toHaveProp('role');
  });

  it('shows no banner while live', async () => {
    await render(<AppHeader page="Ask" />);
    expect(screen.queryByTestId('live-paused')).toBeNull();
  });
});
