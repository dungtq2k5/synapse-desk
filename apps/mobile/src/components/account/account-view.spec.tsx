import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';
import { AccountView } from './account-view';

const mockSignOut = jest.fn();
let mockAvatar: string | null = null;
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      warning: null,
      me: {
        user: {
          id: 'priya',
          fullName: 'Priya Shah',
          email: 'priya@n.health',
          avatarUrl: mockAvatar,
        },
        organizationName: 'Northwind Health',
        permissionCodes: [],
      },
    },
    signOut: mockSignOut,
  }),
}));

jest.mock('nativewind', () => ({
  ...jest.requireActual<object>('nativewind'),
  colorScheme: { set: jest.fn() },
}));
const { mockFiles } = jest.requireMock<{ mockFiles: Map<string, string> }>(
  'expo-file-system',
);

beforeEach(() => {
  jest.clearAllMocks();
  mockFiles.clear();
  mockAvatar = null;
});

describe('AccountView', () => {
  it('says who is signed in, to which organization', async () => {
    await render(<AccountView />);

    expect(screen.getByText('Priya Shah')).toBeOnTheScreen();
    expect(screen.getByText('priya@n.health')).toBeOnTheScreen();
    expect(screen.getByText('PS')).toBeOnTheScreen();
    expect(screen.getByText('Northwind Health')).toBeOnTheScreen();
  });

  it('opens Profile', async () => {
    await render(<AccountView />);
    await fireEvent.press(screen.getByRole('link', { name: 'Profile' }));
    expect(router.push).toHaveBeenCalledWith('/profile');
  });

  it('opens Security', async () => {
    await render(<AccountView />);
    await fireEvent.press(screen.getByRole('link', { name: 'Security' }));
    expect(router.push).toHaveBeenCalledWith('/security');
  });

  it('shows the person’s photo in place of their initials', async () => {
    mockAvatar = 'https://storage.test/priya.jpg';
    await render(<AccountView />);
    expect(screen.getByTestId('account-photo')).toHaveProp('source', {
      uri: 'https://storage.test/priya.jpg',
    });
    expect(screen.queryByText('PS')).toBeNull();
  });

  it('shows the person’s initials when their photo doesn’t load', async () => {
    mockAvatar = 'https://storage.test/gone.jpg';
    await render(<AccountView />);
    await fireEvent(screen.getByTestId('account-photo'), 'error', {
      nativeEvent: { error: 'HTTP 404' },
    });
    expect(screen.getByText('PS')).toBeOnTheScreen();
    expect(screen.queryByTestId('account-photo')).toBeNull();
  });

  it('opens Notification settings', async () => {
    await render(<AccountView />);

    await fireEvent.press(
      screen.getByRole('link', { name: 'Notification settings' }),
    );
    expect(router.push).toHaveBeenCalledWith('/notification-settings');
  });

  it('signs out', async () => {
    mockSignOut.mockResolvedValue(undefined);
    await render(<AccountView />);

    await act(() => fireEvent.press(screen.getByText('Sign out')));
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it('stays, saying why, when signing out fails', async () => {
    mockSignOut.mockRejectedValue(new Error('offline'));
    await render(<AccountView />);

    await act(() => fireEvent.press(screen.getByText('Sign out')));
    expect(
      screen.getByText(
        'Couldn’t sign out. Check your connection and try again.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('Sign out')).toBeEnabled();
  });

  it('follows the phone’s theme by default, and moves the check to a choice', async () => {
    await render(<AccountView />);
    const checked = (theme: string) =>
      (
        screen.getByTestId(`theme-${theme}`).props as {
          accessibilityState?: { checked?: boolean };
        }
      ).accessibilityState?.checked;
    expect(checked('system')).toBe(true);

    await act(() => fireEvent.press(screen.getByText('Dark')));
    expect(checked('dark')).toBe(true);
    expect(checked('system')).toBe(false);
    expect(mockFiles.get('theme')).toBe('dark');
  });
});
