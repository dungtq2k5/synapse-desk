import {
  ApiError,
  otpControllerRequestPhoneVerificationV1,
  otpControllerVerifyPhoneV1,
} from '@synapsedesk/api-client';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { PhoneDialog } from './phone-dialog';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  otpControllerRequestPhoneVerificationV1: jest.fn(),
  otpControllerVerifyPhoneV1: jest.fn(),
}));

const request = jest.mocked(otpControllerRequestPhoneVerificationV1);
const verify = jest.mocked(otpControllerVerifyPhoneV1);

const flush = () => act(() => new Promise((done) => setTimeout(done, 0)));

async function renderDialog(current: string | null = null) {
  const onVerified = jest.fn();
  const onClose = jest.fn();
  await render(
    <PhoneDialog
      open
      current={current}
      onClose={onClose}
      onVerified={onVerified}
    />,
  );
  return { onVerified, onClose };
}

/** Enters `number` and sends the code. */
async function send(number: string) {
  await fireEvent.changeText(screen.getByTestId('phone-number'), number);
  await fireEvent.press(screen.getByTestId('send-code'));
  await flush();
}

beforeEach(() => {
  jest.clearAllMocks();
  request.mockResolvedValue({
    data: { target: '+1•••••••199', expiresInMinutes: 10, codeLength: 6 },
  } as never);
});

describe('PhoneDialog', () => {
  it('asks for the country code before sending', async () => {
    await renderDialog();
    expect(
      screen.getByText('We’ll text a code to confirm it.'),
    ).toBeOnTheScreen();
    await send('555 010 0199');
    expect(
      screen.getByText('Enter the number with its country code, like +1.'),
    ).toBeOnTheScreen();
    expect(request).not.toHaveBeenCalled();
  });

  it('texts a code to the number, its spacing taken out, and verifies it', async () => {
    verify.mockResolvedValue({ data: { verified: true } } as never);
    const { onVerified } = await renderDialog();
    await send('+1 (555) 010-0199');

    expect(request).toHaveBeenCalledWith({ phoneNumber: '+15550100199' });
    expect(screen.getByText('Enter the code')).toBeOnTheScreen();
    expect(screen.getByText(/It expires in 10 minutes\./)).toBeOnTheScreen();
    expect(screen.getByText(/Resend code in/)).toBeOnTheScreen();

    await fireEvent.changeText(screen.getByTestId('phone-code'), '123456');
    await flush();
    expect(verify).toHaveBeenCalledWith({ code: '123456' });
    expect(onVerified).toHaveBeenCalled();
  });

  it.each([4, 8])(
    'takes a code of the %i digits the server says, and verifies it',
    async (codeLength) => {
      request.mockResolvedValue({
        data: { target: '+1•••••••199', expiresInMinutes: 10, codeLength },
      } as never);
      verify.mockResolvedValue({ data: { verified: true } } as never);
      const { onVerified } = await renderDialog();
      await send('+15550100199');
      const slots = screen.getAllByTestId('code-slot');
      expect(slots).toHaveLength(codeLength);
      // Two joined halves: only a half's first slot has round left corners.
      expect(
        slots.flatMap((slot, index) =>
          String(slot.props.className).includes('rounded-l-md') ? [index] : [],
        ),
      ).toEqual([0, codeLength / 2]);

      // The keyboard stops here, which changing the text in a test skips.
      expect(screen.getByTestId('phone-code')).toHaveProp(
        'maxLength',
        codeLength,
      );

      const code = '12345678'.slice(0, codeLength);
      await fireEvent.changeText(
        screen.getByTestId('phone-code'),
        code.slice(0, -1),
      );
      await flush();
      expect(verify).not.toHaveBeenCalled();
      // What the field drops past its end isn't part of the code.
      await fireEvent.changeText(screen.getByTestId('phone-code'), `${code}9`);
      await flush();
      expect(verify).toHaveBeenCalledWith({ code });
      expect(onVerified).toHaveBeenCalled();
    },
  );

  it('says how many tries a wrong code leaves', async () => {
    verify.mockResolvedValue({
      data: { verified: false, attemptsRemaining: 2 },
    } as never);
    await renderDialog();
    await send('+15550100199');
    await fireEvent.changeText(screen.getByTestId('phone-code'), '000000');
    await flush();
    expect(screen.getByRole('alert')).toHaveTextContent(/2/);
  });

  it('asks for a new code once the tries are spent', async () => {
    verify.mockRejectedValue(new ApiError(429, null, null));
    await renderDialog();
    await send('+15550100199');
    await fireEvent.changeText(screen.getByTestId('phone-code'), '000000');
    await flush();
    expect(
      screen.getByText('Too many incorrect attempts. Request a new code.'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Request a new code'));
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('says a code is on its way until the server answers', async () => {
    request.mockReturnValue(new Promise(() => undefined));
    await renderDialog();
    await send('+15550100199');
    expect(screen.getByText('Sending…')).toBeOnTheScreen();
  });

  it('says why a number was refused', async () => {
    request.mockRejectedValue(
      new ApiError(400, {
        error:
          'That phone number isn’t valid. Check the digits and the country code!',
      }),
    );
    await renderDialog();
    await send('+15550100199');
    expect(screen.getByText('Something went wrong')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'That phone number isn’t valid. Check the digits and the country code!',
      ),
    ).toBeOnTheScreen();
    // Nothing is on its way any more: the line names the number instead.
    expect(screen.queryByText('Sending…')).toBeNull();
    expect(screen.getByText('+15550100199')).toBeOnTheScreen();
  });

  it('keeps the current number until the new one is verified, and goes back to change it', async () => {
    await renderDialog('+15550100100');
    expect(screen.getByText('Change phone number')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Your current number stays until the new one is verified.',
      ),
    ).toBeOnTheScreen();
    await send('+15550100199');
    await fireEvent.press(screen.getByText('Change number'));
    expect(screen.getByTestId('phone-number')).toBeOnTheScreen();
  });

  it('cancels', async () => {
    const { onClose } = await renderDialog();
    await fireEvent.press(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps the last code when another can’t be sent yet', async () => {
    request.mockRejectedValue(new ApiError(429, null, 300));
    await renderDialog();
    await send('+15550100199');
    expect(screen.getByText('Too many code requests')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'You can request another code in 5 minutes. The last code we sent still works.',
      ),
    ).toBeOnTheScreen();
  });

  it('says checking is paused, and that a code expired', async () => {
    verify.mockRejectedValueOnce(new ApiError(429, null, 120));
    verify.mockRejectedValueOnce(new ApiError(400, null));
    await renderDialog();
    await send('+15550100199');

    await fireEvent.changeText(screen.getByTestId('phone-code'), '000000');
    await flush();
    expect(screen.getByText('Too many attempts')).toBeOnTheScreen();

    await fireEvent.changeText(screen.getByTestId('phone-code'), '111111');
    await flush();
    expect(
      screen.getByText('That code has expired. Send yourself a new one.'),
    ).toBeOnTheScreen();
  });

  it('offers Resend once the wait is over', async () => {
    jest.useFakeTimers();
    try {
      await renderDialog();
      await fireEvent.changeText(
        screen.getByTestId('phone-number'),
        '+15550100199',
      );
      await fireEvent.press(screen.getByTestId('send-code'));
      await act(() => jest.advanceTimersByTime(0));
      expect(screen.getByText(/Resend code in/)).toBeOnTheScreen();

      await act(() => jest.advanceTimersByTime(61_000));
      await fireEvent.press(screen.getByText('Resend code'));
      await act(() => jest.advanceTimersByTime(0));
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
