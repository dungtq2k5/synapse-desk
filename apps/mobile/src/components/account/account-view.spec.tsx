import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccountView } from './account-view';

const mockSignOut = jest.fn();
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      warning: null,
      me: {
        user: { id: 'priya', fullName: 'Priya Shah', email: 'priya@n.health' },
        organizationName: 'Northwind Health',
        permissionCodes: [],
      },
    },
    signOut: mockSignOut,
  }),
}));

beforeEach(() => jest.clearAllMocks());

describe('AccountView', () => {
  it('says who is signed in, to which organization', async () => {
    await render(<AccountView />);

    expect(screen.getByText('Priya Shah')).toBeOnTheScreen();
    expect(screen.getByText('priya@n.health')).toBeOnTheScreen();
    expect(screen.getByText('PS')).toBeOnTheScreen();
    expect(screen.getByText('Northwind Health')).toBeOnTheScreen();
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
});
