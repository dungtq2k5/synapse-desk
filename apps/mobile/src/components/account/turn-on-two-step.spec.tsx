import {
  ApiError,
  twoFactorAuthControllerActivateV1,
  twoFactorAuthControllerGenerateV1,
} from '@synapsedesk/api-client';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';
import { TurnOnTwoStep } from './turn-on-two-step';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  twoFactorAuthControllerActivateV1: jest.fn(),
  twoFactorAuthControllerGenerateV1: jest.fn(),
}));
/** The screen's leave guard: whether it holds Back. */
const mockGuard = { on: false };
jest.mock('expo-router', () => ({
  router: { back: jest.fn() },
  usePreventRemove: (on: boolean) => {
    mockGuard.on = on;
  },
}));
const mockRefresh = jest.fn();
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({ refresh: mockRefresh }),
}));

const generate = jest.mocked(twoFactorAuthControllerGenerateV1);
const activate = jest.mocked(twoFactorAuthControllerActivateV1);
const URI = 'otpauth://totp/SynapseDesk:priya?secret=JBSWY3DPEHPK3PXP';

beforeEach(() => {
  jest.clearAllMocks();
  mockGuard.on = false;
  mockRefresh.mockResolvedValue(undefined);
  generate.mockResolvedValue({
    data: { otpauthUri: URI, qrCodeDataUrl: 'data:image/png;base64,AAAA' },
  } as never);
});

/** Renders the screen and waits for its key. */
async function renderScreen() {
  await render(<TurnOnTwoStep />);
  await screen.findByText('JBSW Y3DP EHPK 3PXP');
}

/** Types the code and presses Verify and continue. */
async function verify(code: string) {
  await fireEvent.changeText(screen.getByTestId('code'), code);
  await act(() => fireEvent.press(screen.getByTestId('verify-setup')));
}

describe('TurnOnTwoStep', () => {
  it('leads with the key, as design 13 words it, and asks for the secret once', async () => {
    await renderScreen();
    expect(screen.getByText('Step 1 of 2')).toBeOnTheScreen();
    expect(
      screen.getByText('Add this key to an authenticator app.'),
    ).toBeOnTheScreen();
    expect(generate).toHaveBeenCalledTimes(1);
    // Back cancels while nothing has changed.
    expect(mockGuard.on).toBe(false);
  });

  it('says the code didn’t match, in the build’s words, and empties it', async () => {
    activate.mockRejectedValue(new ApiError(400, null));
    await renderScreen();
    await verify('000000');
    expect(
      screen.getByText(
        'That code didn’t match. Check the time on your phone is set automatically, then try the current code.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('code')).toHaveProp('value', '');
  });

  it('turns it on: the codes once, Back held until they’re saved, then Done goes back', async () => {
    activate.mockResolvedValue({
      data: { backupCodes: ['AAAAA-11111', 'BBBBB-22222'] },
    } as never);
    await renderScreen();
    await verify('123456');

    expect(activate).toHaveBeenCalledWith(
      expect.objectContaining({ code: '123456' }),
    );
    expect(mockRefresh).toHaveBeenCalled();
    expect(screen.getByText('Save your backup codes')).toBeOnTheScreen();
    expect(screen.getByText('AAAAA-11111')).toBeOnTheScreen();
    expect(mockGuard.on).toBe(true);
    expect(screen.getByTestId('codes-done')).toBeDisabled();

    await fireEvent.press(screen.getByTestId('codes-saved'));
    expect(mockGuard.on).toBe(false);
    await fireEvent.press(screen.getByTestId('codes-done'));
    expect(router.back).toHaveBeenCalled();
  });

  it('says why setup couldn’t start', async () => {
    generate.mockRejectedValue(
      new ApiError(409, { error: 'Two-step is already on!' }),
    );
    await render(<TurnOnTwoStep />);
    expect(await screen.findByText('Couldn’t start setup')).toBeOnTheScreen();
    expect(screen.getByText('Two-step is already on!')).toBeOnTheScreen();
  });

  it('says to check the connection when setup got no answer', async () => {
    generate.mockRejectedValue(new TypeError('Network request failed'));
    await render(<TurnOnTwoStep />);
    expect(
      await screen.findByText('Check your connection and try again.'),
    ).toBeOnTheScreen();
  });

  it('draws the code’s six slots apart, as the frame does', async () => {
    await renderScreen();
    const slots: string[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== 'object') return;
      const { props, children } = node as {
        props?: { className?: unknown };
        children?: unknown;
      };
      if (
        typeof props?.className === 'string' &&
        props.className.includes('h-11 w-11')
      ) {
        slots.push(props.className);
      }
      walk(children);
    };
    walk(screen.toJSON());
    expect(slots).toHaveLength(6);
    for (const slot of slots) {
      expect(slot).toContain('rounded-l-md');
      expect(slot).toContain('rounded-r-md');
    }
  });
});
