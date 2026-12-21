import {
  usersControllerConfirmAvatarV1,
  usersControllerDeleteAvatarV1,
  usersControllerPresignAvatarV1,
  type UserResponseDto,
} from '@synapsedesk/api-client';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { pickPhotos, takePhoto, type Picked } from '@/lib/attachments';
import { ProfilePhoto } from './profile-photo';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  usersControllerConfirmAvatarV1: jest.fn(),
  usersControllerDeleteAvatarV1: jest.fn(),
  usersControllerPresignAvatarV1: jest.fn(),
}));
const mockSend = jest.fn();
jest.mock('@/lib/attachments', () => ({
  pickPhotos: jest.fn(),
  takePhoto: jest.fn(),
  sendFile: (...args: unknown[]) => mockSend(...args),
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const SIGNED = {
  uploadUrl: 'https://storage.test/avatar',
  uploadMethod: 'PUT',
  uploadHeaders: { 'Content-Type': 'image/jpeg' },
  objectPath: 'avatars/priya.jpg',
  expiresAt: '',
};

const user = (avatarUrl: string | null = null) =>
  ({ id: 'priya', fullName: 'Priya Shah', avatarUrl }) as UserResponseDto;

const photo = (over: Partial<Picked> = {}): Picked => ({
  uri: 'file:///cache/ImagePicker/a.jpg',
  name: 'Photo 2026-12-08 21.05.09.jpg',
  type: 'image/jpeg',
  size: 70_000,
  ...over,
});

const flush = () => act(() => new Promise((done) => setTimeout(done, 0)));

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(usersControllerPresignAvatarV1).mockResolvedValue({
    data: SIGNED,
  } as never);
  mockSend.mockResolvedValue(undefined);
});

describe('ProfilePhoto', () => {
  it('uploads a photo from Photos with the presign’s headers, then confirms it', async () => {
    const onChange = jest.fn();
    const after = user('https://storage.test/priya.jpg');
    jest.mocked(pickPhotos).mockResolvedValue([photo()]);
    jest
      .mocked(usersControllerConfirmAvatarV1)
      .mockResolvedValue({ data: after } as never);
    await render(<ProfilePhoto user={user()} onChange={onChange} />);

    await fireEvent.press(screen.getByTestId('change-photo'));
    expect(screen.getAllByText('JPEG, PNG or WebP, up to 2 MB.')).toHaveLength(
      2,
    );
    // No photo yet: nothing to remove.
    expect(screen.queryByText('Remove')).toBeNull();
    await fireEvent.press(screen.getByText('Photos'));
    await flush();

    expect(pickPhotos).toHaveBeenCalledWith(1);
    expect(usersControllerPresignAvatarV1).toHaveBeenCalledWith({
      contentType: 'image/jpeg',
      sizeBytes: 70_000,
      fileName: 'Photo 2026-12-08 21.05.09.jpg',
    });
    expect(mockSend).toHaveBeenCalledWith(
      SIGNED,
      'file:///cache/ImagePicker/a.jpg',
      expect.any(Function),
    );
    expect(usersControllerConfirmAvatarV1).toHaveBeenCalledWith({
      objectPath: 'avatars/priya.jpg',
    });
    expect(onChange).toHaveBeenCalledWith(after);
  });

  it('refuses a photo over 2 MB before uploading', async () => {
    jest
      .mocked(pickPhotos)
      .mockResolvedValue([photo({ size: 2 * 1024 * 1024 + 1 })]);
    await render(<ProfilePhoto user={user()} onChange={jest.fn()} />);
    await fireEvent.press(screen.getByTestId('change-photo'));
    await fireEvent.press(screen.getByText('Photos'));
    await flush();
    expect(screen.getByText('That photo is too large')).toBeOnTheScreen();
    expect(usersControllerPresignAvatarV1).not.toHaveBeenCalled();
  });

  it('refuses another type, and says when an upload failed', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    jest.mocked(pickPhotos).mockResolvedValue([photo({ type: 'image/heic' })]);
    await render(<ProfilePhoto user={user()} onChange={jest.fn()} />);
    await fireEvent.press(screen.getByTestId('change-photo'));
    await fireEvent.press(screen.getByText('Photos'));
    await flush();
    expect(screen.getByText('Couldn’t upload your photo')).toBeOnTheScreen();
    expect(usersControllerPresignAvatarV1).not.toHaveBeenCalled();

    jest.mocked(pickPhotos).mockResolvedValue([photo()]);
    mockSend.mockRejectedValue(new Error('Storage answered 403'));
    await fireEvent.press(screen.getByTestId('change-photo'));
    await fireEvent.press(screen.getByText('Photos'));
    await flush();
    expect(screen.getByText('Couldn’t upload your photo')).toBeOnTheScreen();
    expect(usersControllerConfirmAvatarV1).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('says the camera is off when it isn’t allowed', async () => {
    jest.mocked(takePhoto).mockResolvedValue('denied');
    await render(<ProfilePhoto user={user()} onChange={jest.fn()} />);
    await fireEvent.press(screen.getByTestId('change-photo'));
    await fireEvent.press(screen.getByText('Camera'));
    await flush();
    expect(screen.getByText('Camera access is off')).toBeOnTheScreen();
  });

  it('shows initials when the photo doesn’t load, still offering Change and Remove', async () => {
    await render(
      <ProfilePhoto
        user={user('https://storage.test/gone.jpg')}
        onChange={jest.fn()}
      />,
    );
    await fireEvent(screen.getByTestId('avatar-photo'), 'error', {
      nativeEvent: { error: 'HTTP 404' },
    });
    expect(screen.getByText('PS')).toBeOnTheScreen();
    expect(screen.getByText('Change photo')).toBeOnTheScreen();
    expect(screen.getByTestId('remove-photo')).toBeOnTheScreen();
  });

  it('removes the photo, busy and dimmed meanwhile, from the button or the sheet', async () => {
    const onChange = jest.fn();
    let removed: (value: unknown) => void = () => undefined;
    jest
      .mocked(usersControllerDeleteAvatarV1)
      .mockReturnValue(new Promise((done) => (removed = done)) as never);
    await render(
      <ProfilePhoto
        user={user('https://storage.test/priya.jpg')}
        onChange={onChange}
      />,
    );
    expect(screen.getByText('Change photo')).toBeOnTheScreen();

    await fireEvent.press(screen.getByTestId('remove-photo'));
    expect(screen.getByTestId('avatar')).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ busy: true }),
    );
    expect(screen.getByTestId('change-photo')).toBeDisabled();
    await act(() => removed({ data: user() }));
    expect(onChange).toHaveBeenCalledWith(user());

    await fireEvent.press(screen.getByTestId('change-photo'));
    const remove = screen.getAllByText('Remove').at(-1)!;
    expect(remove.props.className).toContain('text-destructive');
  });
});
