import {
  ApiError,
  twoFactorAuthControllerAuthenticateV1,
} from '@synapsedesk/api-client';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { TwoStepCode } from './two-step-code';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  twoFactorAuthControllerAuthenticateV1: jest.fn(),
}));
jest.mock('@/components/brand/lockup', () => ({ Lockup: () => null }));

type Element = ReturnType<typeof screen.getByTestId>;

/**
 * Lays `element` out at `y`, `height` tall, in its parent. The view itself
 * must listen: `fireEvent` would otherwise reach a handler further up.
 */
const lay = async (element: Element, y: number, height: number) => {
  expect(element.props.onLayout).toBeInstanceOf(Function);
  await fireEvent(element, 'layout', {
    nativeEvent: { layout: { x: 0, y, width: 300, height } },
  });
};

/** How far below the focused input the scroll view keeps clear of the keyboard. */
const bottomOffset = () =>
  screen.getByTestId('auth-screen').props.bottomOffset as number;

async function renderCode() {
  await render(
    <TwoStepCode
      justEnrolled={false}
      onSignedIn={jest.fn()}
      onBack={jest.fn()}
    />,
  );
}

describe('TwoStepCode', () => {
  it('keeps Verify above the keyboard with the code', async () => {
    await renderCode();
    expect(bottomOffset()).toBe(24);

    // The field starts 8 down, the slots 44 tall at its top (52 down). Verify
    // ends 132 down: 80 below the slots.
    const slots = screen.getByTestId('code').parent!;
    await lay(slots.parent!, 8, 44);
    await lay(slots, 0, 44);
    await lay(screen.getByTestId('verify'), 92, 40);

    expect(bottomOffset()).toBe(24 + 80);
  });

  it('keeps the usual gap until Verify is laid out', async () => {
    await renderCode();
    const slots = screen.getByTestId('code').parent!;
    await lay(slots.parent!, 8, 44);
    await lay(slots, 0, 44);

    expect(bottomOffset()).toBe(24);
  });

  it('keeps Verify above the keyboard with a backup code, under its help', async () => {
    await renderCode();
    await fireEvent.press(screen.getByText('Use a backup code instead'));

    // The field starts 16 down; its input ends 62 into it (78 down), and its
    // help runs on below. Verify ends 190 down: 112 below the input.
    const input = screen.getByTestId('backup-code');
    await lay(input.parent!, 16, 102);
    await lay(input, 30, 32);
    await lay(screen.getByTestId('verify'), 150, 40);

    expect(bottomOffset()).toBe(24 + 112);
  });

  const authenticate = jest.mocked(twoFactorAuthControllerAuthenticateV1);

  it('says a refused code is wrong, and empties the field', async () => {
    authenticate.mockRejectedValue(
      new ApiError(401, { error: 'Invalid code!' }),
    );
    await renderCode();
    await act(() => fireEvent.changeText(screen.getByTestId('code'), '123456'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'That code is wrong or has expired. Enter the current code from your app.',
    );
    expect(screen.getByTestId('code')).toHaveProp('value', '');
  });

  describe.each([
    [
      'no answer',
      new TypeError('Network request failed'),
      'Check your connection and try again.',
    ],
    [
      'a server error',
      new ApiError(503, { error: 'Try again later!' }),
      'Try again later!',
    ],
  ])('%s', (_, failure, words) => {
    it('isn’t called a wrong code, and the code stays', async () => {
      authenticate.mockRejectedValue(failure);
      await renderCode();
      await act(() =>
        fireEvent.changeText(screen.getByTestId('code'), '123456'),
      );
      expect(screen.getByRole('alert')).toHaveTextContent(words);
      expect(screen.getByTestId('code')).toHaveProp('value', '123456');
    });

    it('isn’t called a wrong backup code either', async () => {
      authenticate.mockRejectedValue(failure);
      await renderCode();
      await fireEvent.press(screen.getByText('Use a backup code instead'));
      await fireEvent.changeText(
        screen.getByTestId('backup-code'),
        'ABCDE-12345',
      );
      await act(() => fireEvent.press(screen.getByTestId('verify')));
      expect(screen.getByText(words)).toBeOnTheScreen();
      expect(screen.queryByText(/wrong or has already been used/)).toBeNull();
    });
  });
});
