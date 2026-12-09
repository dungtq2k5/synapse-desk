import {
  ApiError,
  twoFactorAuthControllerDisableV1,
  twoFactorAuthControllerRegenerateBackupCodesV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';
import { TwoStepSection } from './two-step-section';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  twoFactorAuthControllerDisableV1: jest.fn(),
  twoFactorAuthControllerRegenerateBackupCodesV1: jest.fn(),
  // The hook calls its fetch inside the module, past any mock of it.
  useTwoFactorAuthControllerGetBackupCodesStatusV1: () => ({
    data: {
      data: { remaining: 7, used: 3, expiresAt: '2027-10-12T12:00:00Z' },
    },
  }),
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
const mockRefresh = jest.fn();
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({ refresh: mockRefresh }),
}));

const disable = jest.mocked(twoFactorAuthControllerDisableV1);
const regenerate = jest.mocked(twoFactorAuthControllerRegenerateBackupCodesV1);
const CODES = ['AAAAA-11111', 'BBBBB-22222'];

/** Each test's cache, emptied after it so no query's timer outlives it. */
let queryClient: QueryClient;
afterEach(() => queryClient.clear());
beforeEach(() => {
  jest.clearAllMocks();
  mockRefresh.mockResolvedValue(undefined);
});

async function renderSection(
  props: Partial<Parameters<typeof TwoStepSection>[0]> = {},
) {
  queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
  const onSetPassword = jest.fn();
  await render(
    <QueryClientProvider client={queryClient}>
      <TwoStepSection
        enabled
        required={false}
        organizationName="Northwind Health"
        hasPassword
        onSetPassword={onSetPassword}
        {...props}
      />
    </QueryClientProvider>,
  );
  return { onSetPassword };
}

/** The Modal a dialog's content sits in, where Android's Back arrives. */
function modalOf(element: ReturnType<typeof screen.getByText>) {
  let node: typeof element | null = element;
  while (node && node.type !== 'Modal') node = node.parent;
  if (!node) throw new Error('Not inside a Modal');
  return node;
}

describe('TwoStepSection', () => {
  it('turns on from its own screen when it’s off', async () => {
    await renderSection({ enabled: false });
    expect(screen.getByText('Off')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('turn-on-two-step'));
    expect(router.push).toHaveBeenCalledWith('/two-step-on');
  });

  it('says how many backup codes are left and when they expire', async () => {
    await renderSection();
    expect(screen.getByText('On')).toBeOnTheScreen();
    expect(
      screen.getByText('7 of 10 left · They expire on Oct 12, 2027.'),
    ).toBeOnTheScreen();
  });

  it('regenerates the codes with the password, and holds the new ones until they’re saved', async () => {
    regenerate.mockResolvedValue({ data: { backupCodes: CODES } } as never);
    await renderSection();
    await fireEvent.press(screen.getByTestId('regenerate-codes'));
    await act(() => fireEvent.press(screen.getByTestId('confirm-regenerate')));
    expect(screen.getByText('Enter your password.')).toBeOnTheScreen();
    expect(regenerate).not.toHaveBeenCalled();

    await fireEvent.changeText(
      screen.getByTestId('regenerate-password'),
      'Passw0rd!',
    );
    await act(() => fireEvent.press(screen.getByTestId('confirm-regenerate')));
    expect(regenerate).toHaveBeenCalledWith({ password: 'Passw0rd!' });
    expect(screen.getByText('Your new backup codes')).toBeOnTheScreen();
    expect(screen.getByText('AAAAA-11111')).toBeOnTheScreen();
    expect(mockRefresh).toHaveBeenCalled();

    // Done waits for the box; Back doesn't close it either.
    expect(screen.getByTestId('codes-done')).toBeDisabled();
    await fireEvent(
      modalOf(screen.getByLabelText('Your new backup codes')),
      'requestClose',
    );
    expect(screen.getByText('Your new backup codes')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('codes-saved'));
    await fireEvent.press(screen.getByTestId('codes-done'));
    expect(screen.queryByText('Your new backup codes')).toBeNull();
  });

  it('says the password is wrong, and counts down a 429, when regenerating', async () => {
    regenerate.mockRejectedValueOnce(new ApiError(403, null));
    await renderSection();
    await fireEvent.press(screen.getByTestId('regenerate-codes'));
    await fireEvent.changeText(screen.getByTestId('regenerate-password'), 'x');
    await act(() => fireEvent.press(screen.getByTestId('confirm-regenerate')));
    expect(
      screen.getByText('That’s not your current password.'),
    ).toBeOnTheScreen();

    regenerate.mockRejectedValueOnce(new ApiError(429, null, 60));
    await act(() => fireEvent.press(screen.getByTestId('confirm-regenerate')));
    expect(screen.getByText('Too many attempts')).toBeOnTheScreen();
  });

  it('turns off with the password and a code, then reads the account again', async () => {
    disable.mockResolvedValue({} as never);
    await renderSection();
    await fireEvent.press(screen.getByTestId('turn-off-two-step'));
    await act(() => fireEvent.press(screen.getByTestId('confirm-turn-off')));
    expect(screen.getByText('Enter your password.')).toBeOnTheScreen();
    expect(screen.getByText('Enter the 6-digit code.')).toBeOnTheScreen();

    await fireEvent.changeText(
      screen.getByTestId('turn-off-password'),
      'Passw0rd!',
    );
    await fireEvent.changeText(screen.getByTestId('turn-off-code'), '123456');
    await act(() => fireEvent.press(screen.getByTestId('confirm-turn-off')));
    expect(disable).toHaveBeenCalledWith({
      password: 'Passw0rd!',
      code: '123456',
    });
    expect(mockRefresh).toHaveBeenCalled();
    expect(screen.queryByText('Turn off two-step verification?')).toBeNull();
  });

  it('says to check both on a 403, and that the organization requires it on a 400', async () => {
    disable.mockRejectedValueOnce(new ApiError(403, null));
    await renderSection();
    await fireEvent.press(screen.getByTestId('turn-off-two-step'));
    await fireEvent.changeText(screen.getByTestId('turn-off-password'), 'x');
    await fireEvent.changeText(screen.getByTestId('turn-off-code'), '000000');
    await act(() => fireEvent.press(screen.getByTestId('confirm-turn-off')));
    expect(
      screen.getByText('Check your password and the code, then try again.'),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('turn-off-code')).toHaveProp('value', '');

    disable.mockRejectedValueOnce(new ApiError(400, null));
    await fireEvent.changeText(screen.getByTestId('turn-off-code'), '111111');
    await act(() => fireEvent.press(screen.getByTestId('confirm-turn-off')));
    expect(
      screen.getByText('Northwind Health requires two-step verification'),
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('confirm-turn-off')).toBeNull();
    expect(screen.getByText('Close')).toBeOnTheScreen();
  });

  it('can’t be turned off while the organization requires it, and says why', async () => {
    await renderSection({ required: true });
    expect(
      screen.getByText(
        'Northwind Health requires two-step verification, so you can’t turn it off.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('turn-off-two-step')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('turn-off-two-step'));
    expect(screen.queryByText('Turn off two-step verification?')).toBeNull();
  });

  it('points an account without a password at setting one, with nothing to regenerate or turn off', async () => {
    const { onSetPassword } = await renderSection({ hasPassword: false });
    expect(screen.queryByTestId('regenerate-codes')).toBeNull();
    expect(screen.queryByTestId('turn-off-two-step')).toBeNull();
    await fireEvent.press(screen.getByRole('link', { name: 'Set a password' }));
    expect(onSetPassword).toHaveBeenCalled();
  });
});
