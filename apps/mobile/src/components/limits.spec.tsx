import {
  twoFactorAuthControllerActivateV1,
  twoFactorAuthControllerAuthenticateV1,
  usersControllerPresignAvatarV1,
  usersControllerUpdateOwnProfileV1,
  type UserResponseDto,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import {
  pickPhotos,
  type Attachment,
  type Attachments,
} from '@/lib/attachments';
import { ProfilePhoto } from './account/profile-photo';
import { ProfileForm } from './account/profile-view';
import { TwoStepSection } from './account/two-step-section';
import { AttachButton, AttachmentList } from './attachments';
import { TwoStepCode } from './auth/two-step-code';
import { TwoStepSetup } from './auth/two-step-setup';
import { KnowledgeView } from './knowledge/knowledge-view';

// Every limit set to another value than its own, so a number written into a
// screen shows: the screen wouldn't follow.
jest.mock('@synapsedesk/contracts', () => ({
  ...jest.requireActual<object>('@synapsedesk/contracts'),
  MIN_FULL_NAME_LENGTH: 4,
  MAX_FULL_NAME_LENGTH: 12,
  MAX_KNOWLEDGE_QUERY_LENGTH: 40,
  TOTP_CODE_LENGTH: 8,
  MAX_AVATAR_BYTES: 3 * 1024 ** 2,
  MAX_ATTACHMENTS_PER_MESSAGE: 7,
  MAX_ATTACHMENT_BYTES: 4 * 1024 ** 2,
}));
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  twoFactorAuthControllerActivateV1: jest.fn(),
  twoFactorAuthControllerAuthenticateV1: jest.fn(),
  twoFactorAuthControllerGenerateV1: () =>
    Promise.resolve({
      data: {
        otpauthUri: 'otpauth://totp/a?secret=JBSWY3DP',
        qrCodeDataUrl: '',
      },
    }),
  useKnowledgeControllerListArticlesV1: () => ({ data: undefined }),
  useTwoFactorAuthControllerGetBackupCodesStatusV1: () => ({ data: undefined }),
  usersControllerPresignAvatarV1: jest.fn(),
  usersControllerUpdateOwnProfileV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  usePreventRemove: () => undefined,
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('@/components/brand/lockup', () => ({ Lockup: () => null }));
jest.mock('@/lib/attachments', () => ({ pickPhotos: jest.fn() }));
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({
    state: {
      status: 'signed-in',
      me: { organizationName: 'Northwind Health' },
    },
    refresh: jest.fn(),
    setUser: jest.fn(),
  }),
}));

const USER = {
  id: 'priya',
  fullName: 'Priya Shah',
  email: 'priya@n.health',
  isEmailVerified: true,
  avatarUrl: null,
} as UserResponseDto;

let queryClient: QueryClient;
beforeEach(() => {
  jest.clearAllMocks();
  queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false } },
  });
});
afterEach(() => queryClient.clear());

const show = (screenful: ReactElement) =>
  render(
    <QueryClientProvider client={queryClient}>{screenful}</QueryClientProvider>,
  );

const press = (testID: string) =>
  act(() => fireEvent.press(screen.getByTestId(testID)));

describe('a limit changed in the shared packages', () => {
  it.each([
    ['Ana', 'Enter your full name (at least 4 characters).'],
    ['Priya Shah-Lee', 'Use 12 characters or fewer.'],
  ])('moves the profile’s check of a name like %s', async (name, words) => {
    await show(<ProfileForm user={USER} />);
    await fireEvent.changeText(screen.getByTestId('full-name'), name);
    await press('save-profile');
    expect(screen.getByText(words)).toBeOnTheScreen();
    expect(usersControllerUpdateOwnProfileV1).not.toHaveBeenCalled();
  });

  it('moves where the knowledge search stops', async () => {
    await show(<KnowledgeView />);
    expect(screen.getByTestId('knowledge-search')).toHaveProp('maxLength', 40);
  });

  it('moves the length of the code at sign-in', async () => {
    const authenticate = jest
      .mocked(twoFactorAuthControllerAuthenticateV1)
      .mockRejectedValue(new TypeError('Network request failed'));
    await show(
      <TwoStepCode
        justEnrolled={false}
        onSignedIn={jest.fn()}
        onBack={jest.fn()}
      />,
    );
    expect(screen.getAllByTestId('code-slot')).toHaveLength(8);
    expect(
      screen.getByText('Enter the 8-digit code from your authenticator app.'),
    ).toBeOnTheScreen();

    // Sent as the last digit goes in, and by Verify after a failure.
    await act(() =>
      fireEvent.changeText(screen.getByTestId('code'), '12345678'),
    );
    await press('verify');
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it('moves the length of the code in setup', async () => {
    await show(<TwoStepSetup onEnrolled={jest.fn()} onBack={jest.fn()} />);
    expect(
      await screen.findByText('Enter the 8-digit code from the app'),
    ).toBeOnTheScreen();
    expect(
      screen.getByLabelText('Enter the 8-digit code from the app'),
    ).toBeOnTheScreen();

    const activate = jest
      .mocked(twoFactorAuthControllerActivateV1)
      .mockRejectedValue(new TypeError('Network request failed'));
    await fireEvent.changeText(screen.getByTestId('code'), '12345678');
    await act(() => fireEvent.press(screen.getByText('Verify and continue')));
    expect(activate).toHaveBeenCalledTimes(1);
  });

  it('moves the length of the code that turns two-step off', async () => {
    await show(
      <TwoStepSection
        enabled
        required={false}
        organizationName="Northwind Health"
        hasPassword
        onSetPassword={jest.fn()}
      />,
    );
    await press('turn-off-two-step');
    await fireEvent.changeText(screen.getByTestId('turn-off-code'), '1234567');
    await press('confirm-turn-off');
    expect(screen.getByText('Enter the 8-digit code.')).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('turn-off-code'), '12345678');
    await press('confirm-turn-off');
    expect(screen.queryByText('Enter the 8-digit code.')).toBeNull();
  });

  it('moves the largest photo', async () => {
    jest
      .mocked(pickPhotos)
      .mockResolvedValue([
        { uri: '', name: 'a.jpg', type: 'image/jpeg', size: 3 * 1024 ** 2 + 1 },
      ]);
    await show(<ProfilePhoto user={USER} onChange={jest.fn()} />);
    expect(
      screen.getByText('JPEG, PNG or WebP, up to 3 MB.'),
    ).toBeOnTheScreen();
    await press('change-photo');
    await act(() => fireEvent.press(screen.getByText('Photos')));
    expect(screen.getByText('Choose an image up to 3 MB.')).toBeOnTheScreen();
    expect(usersControllerPresignAvatarV1).not.toHaveBeenCalled();
  });

  it('moves what’s said of a full message and a file too large', async () => {
    const large = {
      key: 'a',
      name: 'scan.pdf',
      state: 'too-large',
      percent: 0,
      file: {
        uri: '',
        name: 'scan.pdf',
        type: 'application/pdf',
        size: 5 * 1024 ** 2,
      },
    } satisfies Attachment;
    await show(
      <>
        <AttachButton full onPress={jest.fn()} />
        <AttachmentList files={{ items: [large] } as unknown as Attachments} />
      </>,
    );
    expect(
      screen.getByText('5.0 MB is over the 4 MB limit.'),
    ).toBeOnTheScreen();
    expect(
      screen.getByA11yHint('7 of 7 files. Remove one to attach another.'),
    ).toBeOnTheScreen();
  });
});
