import {
  notificationsControllerForgetDeviceV1,
  notificationsControllerRegisterDeviceV1,
} from '@synapsedesk/api-client';
import {
  getDevicePushTokenAsync,
  getPermissionsAsync,
  requestPermissionsAsync,
  unregisterForNotificationsAsync,
  type NotificationResponse,
} from 'expo-notifications';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  notificationsControllerRegisterDeviceV1: jest.fn(),
  notificationsControllerForgetDeviceV1: jest.fn(),
}));

const register = jest.mocked(notificationsControllerRegisterDeviceV1);
const forget = jest.mocked(notificationsControllerForgetDeviceV1);
const permission = (granted: boolean, canAskAgain = true) =>
  ({ granted, canAskAgain }) as never;

/** The module afresh, so the registered id starts empty each test. */
function push(): typeof import('./push') {
  let module!: typeof import('./push');
  jest.isolateModules(() => {
    module = jest.requireActual<typeof import('./push')>('./push');
  });
  return module;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(getDevicePushTokenAsync)
    .mockResolvedValue({ type: 'android', data: 'fcm-token' });
  register.mockResolvedValue({ data: { id: 'device-1' } } as never);
  forget.mockResolvedValue({} as never);
});

describe('registerForPush', () => {
  it('registers the FCM token, naming this phone, when notifications are allowed', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(true));

    await expect(push().registerForPush({ ask: false })).resolves.toBe(true);
    expect(requestPermissionsAsync).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledWith({
      token: 'fcm-token',
      platform: 'ANDROID',
      deviceName: expect.stringMatching(/^SynapseDesk app on /) as string,
    });
  });

  it('never asks unless told to, and registers nothing unallowed', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(false));

    await expect(push().registerForPush({ ask: false })).resolves.toBe(false);
    expect(requestPermissionsAsync).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it('asks when told to, and registers once allowed', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(false));
    jest.mocked(requestPermissionsAsync).mockResolvedValue(permission(true));

    await expect(push().registerForPush({ ask: true })).resolves.toBe(true);
    expect(register).toHaveBeenCalled();
  });

  it('doesn’t ask again once the person said no for good', async () => {
    jest
      .mocked(getPermissionsAsync)
      .mockResolvedValue(permission(false, false));

    await expect(push().registerForPush({ ask: true })).resolves.toBe(false);
    expect(requestPermissionsAsync).not.toHaveBeenCalled();
  });
});

describe('registerForPush, refused answers', () => {
  it('refuses a token that isn’t FCM’s, registering nothing', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(true));
    jest
      .mocked(getDevicePushTokenAsync)
      .mockResolvedValue({ type: 'ios', data: { apns: 1 } });

    await expect(push().registerForPush({ ask: false })).rejects.toThrow(
      'An FCM token was expected, got ios',
    );
    expect(register).not.toHaveBeenCalled();
  });

  it('refuses a registration answer that names no device', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(true));
    register.mockResolvedValue({ success: true } as never);

    await expect(push().registerForPush({ ask: false })).rejects.toThrow(
      'The device registration had no data',
    );
  });
});

describe('forgetDevice', () => {
  it('removes the row this session registered, once', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(true));
    const module = push();
    await module.registerForPush({ ask: false });

    await module.forgetDevice();
    await module.forgetDevice();
    expect(forget).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenCalledWith('device-1');
  });

  it('has nothing to remove when this session registered nothing', async () => {
    await push().forgetDevice();
    expect(forget).not.toHaveBeenCalled();
  });

  it('never blocks sign-out: when the gateway refuses, it logs the cause and deletes the FCM token', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(true));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const module = push();
    await module.registerForPush({ ask: false });
    forget.mockRejectedValueOnce(new Error('offline'));

    await expect(module.forgetDevice()).resolves.toBeUndefined();
    expect(unregisterForNotificationsAsync).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Removing this phone from pushes failed',
      expect.objectContaining({ message: 'offline' }),
    );
    warn.mockRestore();
  });

  it('leaves the FCM token alone when the row is removed', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(true));
    const module = push();
    await module.registerForPush({ ask: false });

    await module.forgetDevice();
    expect(unregisterForNotificationsAsync).not.toHaveBeenCalled();
  });
});

describe('dropPushToken', () => {
  it('deletes the FCM token and forgets the row, which the gateway can no longer remove', async () => {
    jest.mocked(getPermissionsAsync).mockResolvedValue(permission(true));
    const module = push();
    await module.registerForPush({ ask: false });

    await module.dropPushToken();
    expect(unregisterForNotificationsAsync).toHaveBeenCalledTimes(1);
    await module.forgetDevice();
    expect(forget).not.toHaveBeenCalled();
  });

  it('logs a failure rather than throwing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest
      .mocked(unregisterForNotificationsAsync)
      .mockRejectedValueOnce(new Error('no play services'));

    await expect(push().dropPushToken()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'Deleting this phone’s FCM token failed',
      expect.objectContaining({ message: 'no play services' }),
    );
    warn.mockRestore();
  });
});

describe('tappedTarget', () => {
  const tapped = (data: object | null) =>
    ({
      notification: { request: { identifier: 'n1', content: { data } } },
    }) as unknown as NotificationResponse;

  it('opens a ticket’s request', () => {
    expect(
      push().tappedTarget(tapped({ resourceType: 'TICKET', resourceId: 't1' })),
    ).toEqual({ href: '/tickets/t1', ticket: true });
  });

  it.each([
    [{ resourceType: 'ORGANIZATION', resourceId: 'o1' }],
    [{ resourceType: 'TICKET', resourceId: '' }],
    [{ resourceType: 'TICKET', resourceId: 7 }],
    [{ resourceType: 'TICKET' }],
    [null],
  ])('opens the feed for %j', (data) => {
    expect(push().tappedTarget(tapped(data))).toEqual({
      href: '/notifications',
      ticket: false,
    });
  });
});
