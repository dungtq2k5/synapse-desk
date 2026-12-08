import { fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';
import { AppHeader } from './app-header';

jest.mock('expo-router', () => ({
  router: { back: jest.fn(), canGoBack: jest.fn(), navigate: jest.fn() },
}));
jest.mock('@/lib/realtime', () => ({
  useRealtime: () => ({ socket: null, ready: false, lost: false }),
}));

const REQUESTS = { label: 'My requests', href: '/requests' } as const;

beforeEach(() => jest.clearAllMocks());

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
});
