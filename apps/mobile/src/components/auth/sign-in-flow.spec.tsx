import {
  ApiError,
  authControllerGoogleSignInV1,
  authControllerLoginV1,
  authControllerLoginWithTenantV1,
  twoFactorAuthControllerActivateV1,
  twoFactorAuthControllerAuthenticateV1,
  twoFactorAuthControllerGenerateV1,
} from '@synapsedesk/api-client';
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { openBrowserAsync } from 'expo-web-browser';
import type { SignInNotice } from '@/lib/auth';
import { googleIdToken } from '@/lib/google-sign-in';
import { SignInFlow } from './sign-in-flow';

jest.mock('@/lib/google-sign-in', () => ({ googleIdToken: jest.fn() }));

jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  authControllerGoogleSignInV1: jest.fn(),
  authControllerLoginV1: jest.fn(),
  authControllerLoginWithTenantV1: jest.fn(),
  twoFactorAuthControllerAuthenticateV1: jest.fn(),
  twoFactorAuthControllerGenerateV1: jest.fn(),
  twoFactorAuthControllerActivateV1: jest.fn(),
}));

const mockSignedIn = jest.fn();
let mockNotice: SignInNotice = null;
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: { status: 'signed-out', notice: mockNotice },
    signedIn: mockSignedIn,
  }),
}));

const login = jest.mocked(authControllerLoginV1);
const answer = (data: object) => ({ success: true, data }) as never;

/** Fills the first leg and presses Sign in. */
async function signIn(email = 'maya@northwind.health') {
  await fireEvent.changeText(screen.getByTestId('email'), email);
  await fireEvent.changeText(screen.getByTestId('password'), 'correct horse');
  await fireEvent.press(screen.getByTestId('sign-in'));
  await waitFor(() => expect(login).toHaveBeenCalled());
}

beforeEach(() => {
  jest.clearAllMocks();
  mockNotice = null;
});

describe('SignInFlow’s notice', () => {
  it('says how many sessions signing out everywhere ended', async () => {
    mockNotice = { everywhere: 3 };
    await render(<SignInFlow />);
    expect(screen.getByText('You’ve signed out everywhere')).toBeOnTheScreen();
    expect(
      screen.getByText('3 sessions ended. Sign in again to continue.'),
    ).toBeOnTheScreen();
  });

  it('says one session, in the singular', async () => {
    mockNotice = { everywhere: 1 };
    await render(<SignInFlow />);
    expect(
      screen.getByText('1 session ended. Sign in again to continue.'),
    ).toBeOnTheScreen();
  });
});

describe('SignInFlow with Google', () => {
  const google = jest.mocked(authControllerGoogleSignInV1);

  it('hands the gateway Google’s Firebase token, naming this device, and signs in', async () => {
    jest.mocked(googleIdToken).mockResolvedValue('firebase-token');
    google.mockResolvedValue(answer({ requiresTwoFactor: false, user: {} }));
    await render(<SignInFlow />);
    await fireEvent.press(screen.getByTestId('google'));

    await waitFor(() => expect(mockSignedIn).toHaveBeenCalledWith(null));
    expect(google).toHaveBeenCalledWith({
      idToken: 'firebase-token',
      deviceName: expect.stringMatching(/^SynapseDesk app on /) as string,
    });
  });

  it('goes on to the two-step code when the account has one', async () => {
    jest.mocked(googleIdToken).mockResolvedValue('firebase-token');
    google.mockResolvedValue(
      answer({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: false,
        canRememberDevice: true,
      }),
    );
    await render(<SignInFlow />);
    await fireEvent.press(screen.getByTestId('google'));

    expect(await screen.findByTestId('remember-device')).toBeOnTheScreen();
    expect(mockSignedIn).not.toHaveBeenCalled();
  });

  it('takes a closed picker as a change of mind, not a failure', async () => {
    jest.mocked(googleIdToken).mockResolvedValue(null);
    await render(<SignInFlow />);
    await fireEvent.press(screen.getByTestId('google'));

    await waitFor(() => expect(googleIdToken).toHaveBeenCalled());
    expect(google).not.toHaveBeenCalled();
    expect(screen.queryByText('Couldn’t sign in with Google')).toBeNull();
  });

  it('says Google sign-in failed, and logs why', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    jest.mocked(googleIdToken).mockRejectedValue(new Error('no play'));
    await render(<SignInFlow />);
    await fireEvent.press(screen.getByTestId('google'));

    expect(
      await screen.findByText('Couldn’t sign in with Google'),
    ).toBeOnTheScreen();
    expect(warn).toHaveBeenCalledWith(
      'Google sign-in failed',
      new Error('no play'),
    );
    warn.mockRestore();
  });
});

describe('SignInFlow', () => {
  it.each([
    ['forgot-password', 'http://web.test/forgot-password'],
    ['sign-up', 'http://web.test/sign-up'],
  ])('opens the web’s %s page in the browser', async (testID, url) => {
    await render(<SignInFlow />);
    await fireEvent.press(screen.getByTestId(testID));

    expect(openBrowserAsync).toHaveBeenCalledWith(url);
  });

  it('checks the fields before calling, and says which is wrong', async () => {
    await render(<SignInFlow />);
    await fireEvent.changeText(screen.getByTestId('email'), 'maya@northwind');
    await fireEvent.press(screen.getByTestId('sign-in'));

    expect(
      screen.getByText('Enter an email address like name@company.com.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('Enter your password.')).toBeOnTheScreen();
    expect(login).not.toHaveBeenCalled();
  });

  it('says a wrong password is wrong, and stays on the form', async () => {
    login.mockRejectedValue(
      new ApiError(401, { error: 'Invalid credentials' }),
    );
    await render(<SignInFlow />);
    await signIn();

    expect(
      await screen.findByText('Email or password is incorrect'),
    ).toBeOnTheScreen();
    expect(mockSignedIn).not.toHaveBeenCalled();
  });

  it('says to check the connection when signing in got no answer', async () => {
    login.mockRejectedValue(new TypeError('Network request failed'));
    await render(<SignInFlow />);
    await signIn();

    expect(await screen.findByText('Couldn’t sign in')).toBeOnTheScreen();
    expect(
      screen.getByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
  });

  it('signs in with no second step, naming this device', async () => {
    login.mockResolvedValue(answer({ requiresTwoFactor: false, user: {} }));
    await render(<SignInFlow />);
    await signIn(' maya@northwind.health ');

    expect(login).toHaveBeenCalledWith({
      email: 'maya@northwind.health',
      password: 'correct horse',
      deviceName: expect.stringMatching(/^SynapseDesk app on /) as string,
    });
    expect(mockSignedIn).toHaveBeenCalledWith(null);
  });

  it('asks for the two-step code, and hands on the answer’s warning', async () => {
    login.mockResolvedValue(
      answer({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: false,
        canRememberDevice: true,
      }),
    );
    jest
      .mocked(twoFactorAuthControllerAuthenticateV1)
      .mockResolvedValue(answer({ warning: '2 backup codes left' }));
    await render(<SignInFlow />);
    await signIn();

    await fireEvent.press(await screen.findByTestId('remember-device'));
    await fireEvent.changeText(screen.getByTestId('code'), '482 913');
    await screen.findByText('Verifying…');

    expect(twoFactorAuthControllerAuthenticateV1).toHaveBeenCalledWith(
      expect.objectContaining({ code: '482913', rememberDevice: true }),
    );
    expect(mockSignedIn).toHaveBeenCalledWith('2 backup codes left');
  });

  it('lets a person who belongs to several organizations choose one', async () => {
    login.mockResolvedValue(
      answer({
        requiresTenantSelection: true,
        tenants: [
          {
            organizationId: 'o1',
            name: 'Northwind Health',
            slug: 'northwind-health',
          },
          {
            organizationId: 'o2',
            name: 'Contoso Retail',
            slug: 'contoso-retail',
          },
        ],
      }),
    );
    jest
      .mocked(authControllerLoginWithTenantV1)
      .mockResolvedValue(answer({ requiresTwoFactor: false, user: {} }));
    await render(<SignInFlow />);
    await signIn();

    await fireEvent.press(await screen.findByText('Contoso Retail'));
    await screen.findByText('Choose an organization');

    expect(authControllerLoginWithTenantV1).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'o2' }),
    );
    expect(mockSignedIn).toHaveBeenCalledWith(null);
  });

  it('sets up two-step when the organization requires it, and holds Continue until the codes are saved', async () => {
    login.mockResolvedValue(
      answer({
        requiresTwoFactor: true,
        requiresTwoFactorSetup: true,
        canRememberDevice: true,
      }),
    );
    jest.mocked(twoFactorAuthControllerGenerateV1).mockResolvedValue(
      answer({
        otpauthUri: 'otpauth://totp/SynapseDesk:maya?secret=JBSWY3DPEHPK3PXP',
        qrCodeDataUrl: 'data:image/png;base64,AAAA',
      }),
    );
    jest
      .mocked(twoFactorAuthControllerActivateV1)
      .mockResolvedValue(
        answer({ backupCodes: ['ABCDE-12345', 'FGHJK-23456'], user: {} }),
      );
    await render(<SignInFlow />);
    await signIn();

    expect(await screen.findByText('JBSW Y3DP EHPK 3PXP')).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('code'), '123456');
    await fireEvent.press(screen.getByTestId('verify-setup'));

    expect(await screen.findByText('ABCDE-12345')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('continue'));
    expect(mockSignedIn).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('codes-saved'));
    await fireEvent.press(screen.getByTestId('continue'));
    expect(mockSignedIn).toHaveBeenCalledWith(null);
  });
});
