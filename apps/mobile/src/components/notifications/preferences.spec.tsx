import {
  notificationsControllerUpdatePreferenceV1,
  useNotificationsControllerListPreferencesV1,
  type PreferenceResponseDto,
} from '@synapsedesk/api-client';
import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import { getPermissionsAsync } from 'expo-notifications';
import { AppState, Linking, type AppStateStatus } from 'react-native';
import { NotificationPreferences } from './preferences';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  notificationsControllerUpdatePreferenceV1: jest.fn(),
  useNotificationsControllerListPreferencesV1: jest.fn(),
}));
let mockPhoneVerified = false;
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      me: { user: { id: 'u3', isPhoneVerified: mockPhoneVerified } },
    },
  }),
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const TYPES = [
  '*',
  'ticket.assigned',
  'ticket.reassigned',
  'ticket.escalated',
  'ticket.status_changed',
  'ticket.message_created',
  'billing.plan_changed',
];
const CHANNELS = ['IN_APP', 'PUSH', 'EMAIL', 'SMS'] as const;

/** The server's list: every type on every channel, on by default but SMS. */
function preferences(
  over: Partial<Record<string, Partial<PreferenceResponseDto>>> = {},
): PreferenceResponseDto[] {
  return TYPES.flatMap((type) =>
    CHANNELS.map(
      (channel) =>
        ({
          type,
          channel,
          isEnabled: channel !== 'SMS',
          digest: 'IMMEDIATE',
          source: 'DEFAULT',
          ...over[`${type}|${channel}`],
        }) as PreferenceResponseDto,
    ),
  );
}

const refetch = jest.fn(() => Promise.resolve());
const listed = (items: PreferenceResponseDto[] | null, isError = false) =>
  jest.mocked(useNotificationsControllerListPreferencesV1).mockReturnValue({
    data: items ? { data: items } : undefined,
    isError,
    refetch,
  } as never);

const allow = (granted: boolean) =>
  jest
    .mocked(getPermissionsAsync)
    .mockResolvedValue({ granted, canAskAgain: true } as never);

const switchOf = (name: string) => screen.getByRole('switch', { name });

async function renderSettings() {
  await render(<NotificationPreferences />);
  // The permission is read after the first render.
  await act(async () => {});
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPhoneVerified = false;
  allow(true);
  listed(preferences());
});

describe('NotificationPreferences', () => {
  it('lists All types and the Tickets types, each on In-app, Push, Email and SMS', async () => {
    await renderSettings();

    expect(
      screen
        .getAllByRole('switch')
        .slice(0, 4)
        .map((each) => each.props.accessibilityLabel),
    ).toEqual([
      'All types, In-app',
      'All types, Push',
      'All types, Email',
      'All types, SMS',
    ]);
    for (const type of [
      'Assigned to you',
      'Reassigned',
      'Escalated',
      'Status changed',
      'New messages',
    ]) {
      expect(switchOf(`${type}, Push`)).toBeOnTheScreen();
    }
    // An administrator's group isn't offered, though the server lists it.
    expect(screen.queryByText('Plan changed')).toBeNull();
    expect(
      screen.getByText('Some notifications are for administrators'),
    ).toBeOnTheScreen();
  });

  it('says where each value comes from', async () => {
    listed(
      preferences({
        '*|EMAIL': { source: 'EXPLICIT' },
        'ticket.assigned|EMAIL': { source: 'WILDCARD' },
      }),
    );
    await renderSettings();

    const all = screen.getByLabelText('All types');
    expect(within(all).getByText('Set by you')).toBeOnTheScreen();
    const assigned = screen.getByLabelText('Assigned to you');
    expect(within(assigned).getByText('From “All types”')).toBeOnTheScreen();
  });

  it('saves a switch as it changes, the person’s own setting', async () => {
    jest
      .mocked(notificationsControllerUpdatePreferenceV1)
      .mockResolvedValue({} as never);
    await renderSettings();

    await act(() => fireEvent.press(switchOf('All types, Push')));
    expect(notificationsControllerUpdatePreferenceV1).toHaveBeenCalledWith({
      type: '*',
      channel: 'PUSH',
      isEnabled: false,
    });
    expect(refetch).toHaveBeenCalled();
    expect(screen.getByText('Saved')).toBeOnTheScreen();
  });

  it('shows a change while it saves, and says when it couldn’t', async () => {
    let fail: (error: Error) => void = () => undefined;
    jest.mocked(notificationsControllerUpdatePreferenceV1).mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }) as never,
    );
    await renderSettings();

    await fireEvent.press(switchOf('New messages, In-app'));
    expect(switchOf('New messages, In-app')).not.toBeChecked();
    expect(screen.getByText('Saving…')).toBeOnTheScreen();

    await act(async () => {
      fail(new Error('offline'));
      await Promise.resolve();
    });
    // Back to the server's value.
    expect(switchOf('New messages, In-app')).toBeChecked();
    expect(
      screen.getByText(
        'Couldn’t save that change. It’s back to how it was. Try again in a moment.',
      ),
    ).toHaveProp('role', 'alert');
  });

  it('chooses how often email comes, in a sheet', async () => {
    jest
      .mocked(notificationsControllerUpdatePreferenceV1)
      .mockResolvedValue({} as never);
    await renderSettings();

    await fireEvent.press(
      screen.getByLabelText('New messages, Email, how often: Right away'),
    );
    const sheet = screen.getByLabelText('New messages, Email, how often');
    await act(() => fireEvent.press(within(sheet).getByText('Hourly')));
    expect(notificationsControllerUpdatePreferenceV1).toHaveBeenCalledWith({
      type: 'ticket.message_created',
      channel: 'EMAIL',
      digest: 'HOURLY',
    });
  });

  it('offers no how-often while email is off', async () => {
    listed(preferences({ '*|EMAIL': { isEnabled: false } }));
    await renderSettings();

    const often = screen.getByLabelText(
      'All types, Email, how often: Right away',
    );
    expect(often).toBeDisabled();
    // Pressed anyway, it opens nothing.
    await fireEvent.press(often);
    expect(screen.queryByLabelText('All types, Email, how often')).toBeNull();
  });

  it('holds SMS until a phone is verified, saying why', async () => {
    await renderSettings();

    expect(
      screen.getByText('SMS: verify a phone number to get texts.'),
    ).toBeOnTheScreen();
    expect(switchOf('All types, SMS')).toBeDisabled();
    // Pressed anyway, it saves nothing.
    await fireEvent.press(switchOf('All types, SMS'));
    expect(notificationsControllerUpdatePreferenceV1).not.toHaveBeenCalled();
    expect(switchOf('All types, SMS')).toHaveProp(
      'accessibilityHint',
      'Verify a phone number to get texts.',
    );
  });

  it('lets SMS change with a verified phone', async () => {
    mockPhoneVerified = true;
    await renderSettings();

    expect(
      screen.queryByText('SMS: verify a phone number to get texts.'),
    ).toBeNull();
    expect(switchOf('All types, SMS')).toBeEnabled();
  });

  it('with notifications off on the phone: the alert, and Push held as saved', async () => {
    allow(false);
    const open = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    listed(preferences({ '*|PUSH': { isEnabled: false, source: 'EXPLICIT' } }));
    await renderSettings();

    expect(
      screen.getByText('Notifications are off on this phone'),
    ).toBeOnTheScreen();
    const push = switchOf('All types, Push, off on this phone');
    expect(push).toBeDisabled();
    expect(push).not.toBeChecked();
    expect(switchOf('New messages, Push, off on this phone')).toBeChecked();
    expect(screen.getAllByText('Off on this phone')).toHaveLength(6);
    // The other channels are as they were.
    expect(switchOf('All types, Email')).toBeEnabled();

    await fireEvent.press(screen.getByText('Open Android settings'));
    expect(open).toHaveBeenCalled();
  });

  it('reads the permission again on return, and lets Push change once allowed', async () => {
    allow(false);
    const listeners: ((state: AppStateStatus) => void)[] = [];
    jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_event, listener) => {
        listeners.push(listener);
        return { remove: jest.fn() };
      });
    await renderSettings();
    expect(
      screen.getByText('Notifications are off on this phone'),
    ).toBeOnTheScreen();

    allow(true);
    await act(async () => {
      listeners.forEach((listener) => listener('active'));
      await Promise.resolve();
    });
    expect(
      screen.queryByText('Notifications are off on this phone'),
    ).toBeNull();
    expect(switchOf('All types, Push')).toBeEnabled();
  });

  it('counts a permission it can’t read as allowed, and says so in the log', async () => {
    jest.mocked(getPermissionsAsync).mockRejectedValue(new Error('no module'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await renderSettings();

    expect(warn).toHaveBeenCalledWith(
      'Reading the notification permission failed',
      expect.any(Error),
    );
    expect(
      screen.queryByText('Notifications are off on this phone'),
    ).toBeNull();
  });

  it('says it couldn’t load, and tries again', async () => {
    listed(null, true);
    await renderSettings();

    await fireEvent.press(screen.getByText('Try again'));
    expect(refetch).toHaveBeenCalled();
    expect(screen.queryByRole('switch')).toBeNull();
  });
});
