import {
  twoFactorAuthControllerActivateV1,
  twoFactorAuthControllerGenerateV1,
} from '@synapsedesk/api-client';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { TwoStepSetup } from './two-step-setup';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  twoFactorAuthControllerActivateV1: jest.fn(),
  twoFactorAuthControllerGenerateV1: jest.fn(),
}));
jest.mock('@/components/brand/lockup', () => ({ Lockup: () => null }));

const URI = 'otpauth://totp/SynapseDesk:maya?secret=JBSWY3DPEHPK3PXP';

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(twoFactorAuthControllerGenerateV1).mockResolvedValue({
    data: { otpauthUri: URI, qrCodeDataUrl: 'data:image/png;base64,AAAA' },
  } as never);
});

async function renderSetup() {
  await render(<TwoStepSetup onEnrolled={jest.fn()} onBack={jest.fn()} />);
  await screen.findByText('JBSW Y3DP EHPK 3PXP');
}

describe('TwoStepSetup', () => {
  it('leads with the key, for an authenticator app', async () => {
    await renderSetup();
    expect(
      screen.getByText(
        'Your organization requires a second step when you sign in. Add this key to an authenticator app.',
      ),
    ).toBeOnTheScreen();
    expect(
      screen.getByText('Or enter this key in your app:'),
    ).toBeOnTheScreen();
  });

  it('hands the key to an authenticator app', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await renderSetup();

    await act(() =>
      fireEvent.press(screen.getByText('Open in authenticator app')),
    );
    expect(open).toHaveBeenCalledWith(URI);
    expect(screen.queryByText(/No app on this phone/)).toBeNull();
  });

  it('says so when no app takes it, keeping the key', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no handler'));
    await renderSetup();

    await act(() =>
      fireEvent.press(screen.getByText('Open in authenticator app')),
    );
    expect(
      screen.getByText(
        'No app on this phone opened the key. Copy it into your authenticator app instead.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('JBSW Y3DP EHPK 3PXP')).toBeOnTheScreen();
  });

  it('keeps "Verify and continue" above the keyboard with the code', async () => {
    await renderSetup();
    // The view itself must listen: `fireEvent` would otherwise reach a
    // handler further up.
    const lay = async (
      element: ReturnType<typeof screen.getByTestId>,
      y: number,
      height: number,
    ) => {
      expect(element.props.onLayout).toBeInstanceOf(Function);
      await fireEvent(element, 'layout', {
        nativeEvent: { layout: { x: 0, y, width: 300, height } },
      });
    };

    // The field starts 8 down; under its label, the slots end 72 into it (80
    // down). The button ends 140 down: 60 below the slots.
    const slots = screen.getByTestId('code').parent!;
    await lay(slots.parent!, 8, 72);
    await lay(slots, 28, 44);
    await lay(screen.getByTestId('verify-setup'), 100, 40);

    expect(screen.getByTestId('auth-screen')).toHaveProp(
      'bottomOffset',
      24 + 60,
    );
  });

  it('says to check the connection when the code got no answer', async () => {
    jest
      .mocked(twoFactorAuthControllerActivateV1)
      .mockRejectedValue(new TypeError('Network request failed'));
    await renderSetup();
    await fireEvent.changeText(screen.getByTestId('code'), '123456');
    await act(() => fireEvent.press(screen.getByText('Verify and continue')));
    expect(
      screen.getByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
  });

  it('folds the QR code away until asked for', async () => {
    await renderSetup();
    expect(
      screen.queryByLabelText('QR code for setting up two-step verification'),
    ).toBeNull();
    expect(screen.getByTestId('toggle-qr')).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ expanded: false }),
    );

    await fireEvent.press(screen.getByText('Show QR code'));
    expect(
      screen.getByLabelText('QR code for setting up two-step verification'),
    ).toBeOnTheScreen();
    expect(screen.getByText('Hide QR code')).toBeOnTheScreen();
  });
});
