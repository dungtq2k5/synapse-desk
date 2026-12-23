import {
  ApiError,
  authControllerChangePasswordV1,
  authControllerForgotPasswordV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { PasswordSection, signedOutElsewhere } from './password-section';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  authControllerChangePasswordV1: jest.fn(),
  authControllerForgotPasswordV1: jest.fn(),
}));

const change = jest.mocked(authControllerChangePasswordV1);
const forgot = jest.mocked(authControllerForgotPasswordV1);

/** Each test's cache, emptied after it so no query's timer outlives it. */
let queryClient: QueryClient | undefined;
afterEach(() => queryClient?.clear());
beforeEach(() => jest.clearAllMocks());

async function renderSection(hasPassword = true) {
  queryClient = new QueryClient();
  await render(
    <QueryClientProvider client={queryClient}>
      <PasswordSection email="priya@n.health" hasPassword={hasPassword} />
    </QueryClientProvider>,
  );
}

/** Fills the three fields and presses Change password. */
async function submit(current: string, next: string, confirm = next) {
  await fireEvent.changeText(screen.getByTestId('current-password'), current);
  await fireEvent.changeText(screen.getByTestId('new-password'), next);
  await fireEvent.changeText(screen.getByTestId('confirm-password'), confirm);
  await act(() => fireEvent.press(screen.getByTestId('change-password')));
}

describe('signedOutElsewhere', () => {
  it('counts the other devices', () => {
    expect(signedOutElsewhere(0)).toBe('No other devices were signed in.');
    expect(signedOutElsewhere(1)).toBe(
      'You were signed out on 1 other device.',
    );
    expect(signedOutElsewhere(3)).toBe(
      'You were signed out on 3 other devices.',
    );
  });
});

describe('PasswordSection, changing the password', () => {
  it('names what the new password lacks, and a confirmation that doesn’t match, before sending', async () => {
    await renderSection();
    await submit('', 'Abcdefghij', 'Abcdefghik');

    expect(screen.getByText('Enter your current password.')).toBeOnTheScreen();
    expect(
      screen.getByText('Your password needs a number and a symbol.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('The passwords don’t match.')).toBeOnTheScreen();
    expect(screen.getByLabelText('A number, not met')).toBeOnTheScreen();
    expect(screen.getByLabelText('An uppercase letter, met')).toBeOnTheScreen();
    expect(change).not.toHaveBeenCalled();
  });

  it('changes it, says how many devices were signed out, and empties the fields', async () => {
    change.mockResolvedValue({ data: { revokedSessionCount: 2 } } as never);
    await renderSection();
    await submit('Old-passw0rd', 'New-passw0rd');

    expect(change).toHaveBeenCalledWith({
      currentPassword: 'Old-passw0rd',
      newPassword: 'New-passw0rd',
    });
    expect(screen.getByText('Password changed')).toBeOnTheScreen();
    expect(
      screen.getByText('You were signed out on 2 other devices.'),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('current-password')).toHaveProp('value', '');
    expect(screen.getByTestId('new-password')).toHaveProp('value', '');
  });

  it('says the current password is wrong on a 403, and the server’s rule on a 400', async () => {
    change.mockRejectedValueOnce(new ApiError(403, null));
    await renderSection();
    await submit('wrong', 'New-passw0rd');
    expect(
      screen.getByText('That’s not your current password.'),
    ).toBeOnTheScreen();

    change.mockRejectedValueOnce(
      new ApiError(400, { error: 'Choose a password you haven’t used.' }),
    );
    await act(() => fireEvent.press(screen.getByTestId('change-password')));
    expect(
      screen.getByText('Choose a password you haven’t used.'),
    ).toBeOnTheScreen();
    // Under New password, not as the section's failure.
    expect(screen.queryByText('Couldn’t change your password')).toBeNull();
  });

  it('counts down a 429, and says why anything else failed', async () => {
    change.mockRejectedValueOnce(new ApiError(429, null, 120));
    await renderSection();
    await submit('Old-passw0rd', 'New-passw0rd');
    expect(screen.getByText('Too many attempts')).toBeOnTheScreen();

    change.mockRejectedValueOnce(new TypeError('Network request failed'));
    await act(() => fireEvent.press(screen.getByTestId('change-password')));
    expect(screen.getByText('Couldn’t change your password')).toBeOnTheScreen();
    expect(
      screen.getByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
  });
});

describe('PasswordSection, without a password (Google only)', () => {
  it('sends the link to set one, and says where it went', async () => {
    forgot.mockResolvedValue({} as never);
    await renderSection(false);
    expect(screen.getByText('You sign in with Google')).toBeOnTheScreen();

    await act(() => fireEvent.press(screen.getByTestId('set-password')));
    expect(forgot).toHaveBeenCalledWith({ email: 'priya@n.health' });
    expect(screen.getByText('Check your email')).toBeOnTheScreen();
  });

  it('says when sending is paused, and when the link didn’t send', async () => {
    forgot.mockRejectedValueOnce(new ApiError(429, null, 60));
    await renderSection(false);
    await act(() => fireEvent.press(screen.getByTestId('set-password')));
    expect(screen.getByText('Too many requests')).toBeOnTheScreen();

    forgot.mockRejectedValueOnce(new TypeError('Network request failed'));
    await act(() => fireEvent.press(screen.getByTestId('set-password')));
    expect(screen.getByText('Couldn’t send the link')).toBeOnTheScreen();
    expect(
      screen.getByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
  });
});
