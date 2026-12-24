import {
  ApiError,
  usersControllerUpdateOwnProfileV1,
  type UserResponseDto,
} from '@synapsedesk/api-client';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { ProfileForm } from './profile-view';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  usersControllerUpdateOwnProfileV1: jest.fn(),
}));
const mockSetUser = jest.fn();
const mockRefresh = jest.fn();
jest.mock('@/lib/auth', () => ({
  useAuth: () => ({ setUser: mockSetUser, refresh: mockRefresh }),
}));
/** The screen's leave guard: whether it's on, and what it does when Back is pressed. */
const mockGuard: {
  on: boolean;
  onBack?: (event: { repeat: () => void }) => void;
} = { on: false };
jest.mock('expo-router', () => ({
  usePreventRemove: (
    on: boolean,
    onBack: (event: { repeat: () => void }) => void,
  ) => {
    mockGuard.on = on;
    mockGuard.onBack = onBack;
  },
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const update = jest.mocked(usersControllerUpdateOwnProfileV1);

const user = (over: Partial<UserResponseDto> = {}) =>
  ({
    id: 'priya',
    fullName: 'Priya Shah',
    email: 'priya@n.health',
    isEmailVerified: true,
    phoneNumber: null,
    isPhoneVerified: false,
    avatarUrl: null,
    dob: '1990-03-14',
    gender: 'FEMALE',
    ...over,
  }) as UserResponseDto;

/** Types `keys` one at a time, as a keypad does, each onto what the field shows. */
async function typeKeys(testID: string, keys: string) {
  for (const key of keys) {
    const field = screen.getByTestId(testID);
    await fireEvent.changeText(field, `${String(field.props.value)}${key}`);
  }
}

async function renderForm(over: Partial<UserResponseDto> = {}) {
  await render(<ProfileForm user={user(over)} />);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGuard.on = false;
});

describe('ProfileForm', () => {
  it('shows the profile as the web has it, the date in US order', async () => {
    await renderForm();
    expect(screen.getByTestId('full-name')).toHaveProp('value', 'Priya Shah');
    expect(screen.getByTestId('dob')).toHaveProp('value', '03/14/1990');
    expect(screen.getByLabelText('Gender: Female')).toBeOnTheScreen();
    expect(screen.getByText('Verified')).toBeOnTheScreen();
    expect(screen.getByText('Your email can’t be changed.')).toBeOnTheScreen();
    expect(screen.getByText('No phone number added.')).toBeOnTheScreen();
    expect(screen.getByTestId('save-profile')).toBeDisabled();
  });

  it('saves the changes trimmed, the date as ISO, and says Saved', async () => {
    const saved = user({ fullName: 'Priya Rao', dob: '1991-04-02' });
    update.mockResolvedValue({ data: saved } as never);
    await renderForm();

    await fireEvent.changeText(screen.getByTestId('full-name'), ' Priya Rao ');
    await fireEvent.changeText(screen.getByTestId('dob'), '04/02/1991');
    await fireEvent.press(screen.getByLabelText('Gender: Female'));
    await fireEvent.press(screen.getByText('Prefer not to say'));
    expect(screen.getByText('Unsaved changes')).toBeOnTheScreen();
    expect(mockGuard.on).toBe(true);

    await act(() => fireEvent.press(screen.getByTestId('save-profile')));
    expect(update).toHaveBeenCalledWith({
      fullName: 'Priya Rao',
      dob: '1991-04-02',
      gender: 'UNSPECIFIED',
    });
    expect(screen.getByText('Saved')).toBeOnTheScreen();
    expect(mockSetUser).toHaveBeenCalledWith(saved);
    expect(mockGuard.on).toBe(false);
  });

  it('puts the slashes in a date typed as digits on the number pad, and saves it as ISO', async () => {
    update.mockResolvedValue({ data: user({ dob: '1990-03-14' }) } as never);
    await renderForm({ dob: null });

    await typeKeys('dob', '03141990');
    expect(screen.getByTestId('dob')).toHaveProp('value', '03/14/1990');
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ dob: '1990-03-14' }),
    );
  });

  it('takes a month and day typed as one digit before a slash', async () => {
    update.mockResolvedValue({ data: user({ dob: '1990-03-04' }) } as never);
    await renderForm({ dob: null });

    await typeKeys('dob', '3/4/1990');
    expect(screen.getByTestId('dob')).toHaveProp('value', '03/04/1990');
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ dob: '1990-03-04' }),
    );
  });

  it('counts a new gender alone as a change to save', async () => {
    await renderForm();
    await fireEvent.press(screen.getByLabelText('Gender: Female'));
    await fireEvent.press(screen.getByText('Other'));
    expect(screen.getByLabelText('Gender: Other')).toBeOnTheScreen();
    expect(screen.getByText('Unsaved changes')).toBeOnTheScreen();
    expect(screen.getByTestId('save-profile')).toBeEnabled();
  });

  it('clears the date with an empty field', async () => {
    update.mockResolvedValue({ data: user({ dob: null }) } as never);
    await renderForm();
    await fireEvent.changeText(screen.getByTestId('dob'), '  ');
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ dob: null }));
  });

  it('asks for a name of 2 characters and a real date before sending', async () => {
    await renderForm();
    await fireEvent.changeText(screen.getByTestId('full-name'), ' P ');
    await fireEvent.changeText(screen.getByTestId('dob'), '02/30/1990');
    await fireEvent.press(screen.getByTestId('save-profile'));

    expect(
      screen.getByText('Enter your full name (at least 2 characters).'),
    ).toBeOnTheScreen();
    expect(screen.getByText('Enter a date like 03/14/1990.')).toBeOnTheScreen();
    expect(update).not.toHaveBeenCalled();
  });

  it('takes a name of 150 characters, and asks for a shorter one past that', async () => {
    update.mockResolvedValue({ data: user() } as never);
    await renderForm();
    await fireEvent.changeText(
      screen.getByTestId('full-name'),
      'P'.repeat(151),
    );
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));
    expect(screen.getByText('Use 150 characters or fewer.')).toBeOnTheScreen();
    expect(update).not.toHaveBeenCalled();

    await fireEvent.changeText(
      screen.getByTestId('full-name'),
      ` ${'P'.repeat(150)} `,
    );
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ fullName: 'P'.repeat(150) }),
    );
  });

  it('says it couldn’t save, keeping the changes', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    update.mockRejectedValue(new Error('offline'));
    await renderForm();
    await fireEvent.changeText(screen.getByTestId('full-name'), 'Priya Rao');
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));

    expect(screen.getByText('Couldn’t save your profile')).toBeOnTheScreen();
    expect(screen.getByTestId('full-name')).toHaveProp('value', 'Priya Rao');
    expect(mockGuard.on).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  it('says under the name why the server refused it, and saves once it’s changed', async () => {
    const words = 'A name can’t contain emoji!';
    const announced = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    update.mockRejectedValueOnce(
      new ApiError(400, { error: words, details: { fields: ['fullName'] } }),
    );
    await renderForm();
    await fireEvent.changeText(screen.getByTestId('full-name'), 'Priya 😀');
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));

    expect(screen.getByText(words)).toBeOnTheScreen();
    expect(announced.mock.calls).toEqual([[words]]);
    expect(screen.queryByText('Couldn’t save your profile')).toBeNull();
    expect(screen.queryByText('Saving…')).toBeNull();
    expect(screen.getByTestId('full-name')).toHaveProp('value', 'Priya 😀');

    update.mockResolvedValue({
      data: user({ fullName: 'Priya Rao' }),
    } as never);
    await fireEvent.changeText(screen.getByTestId('full-name'), 'Priya Rao');
    await act(() => fireEvent.press(screen.getByTestId('save-profile')));
    expect(screen.queryByText(words)).toBeNull();
    expect(mockGuard.on).toBe(false);
  });

  it.each([
    ['another field', ['dob']],
    ['more than the name', ['fullName', 'dob']],
  ])(
    'blames no field when the server refused %s: its sentence isn’t the name’s alone',
    async (_what, fields) => {
      jest.spyOn(console, 'warn').mockImplementation();
      update.mockRejectedValueOnce(
        new ApiError(400, { error: 'Refused!', details: { fields } }),
      );
      await renderForm();
      await fireEvent.changeText(screen.getByTestId('full-name'), 'Priya Rao');
      await act(() => fireEvent.press(screen.getByTestId('save-profile')));
      expect(screen.getByText('Couldn’t save your profile')).toBeOnTheScreen();
      expect(screen.queryByText('Refused!')).toBeNull();
    },
  );

  it('asks before leaving with unsaved changes: Keep editing stays, Discard goes', async () => {
    await renderForm();
    await fireEvent.changeText(screen.getByTestId('full-name'), 'Priya Rao');
    const repeat = jest.fn();

    await act(() => mockGuard.onBack?.({ repeat }));
    expect(screen.getByText('Discard unsaved changes?')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Keep editing'));
    expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
    expect(repeat).not.toHaveBeenCalled();

    await act(() => mockGuard.onBack?.({ repeat }));
    await fireEvent.press(screen.getByTestId('discard-changes'));
    expect(repeat).toHaveBeenCalledTimes(1);
  });

  it('says an unverified email isn’t verified, and shows a verified phone', async () => {
    await renderForm({
      isEmailVerified: false,
      phoneNumber: '+15550100199',
      isPhoneVerified: true,
    });
    expect(screen.getByText('Not verified')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'Not verified yet. Verify it to invite people. Your email can’t be changed.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByText('+15550100199')).toBeOnTheScreen();
    expect(screen.getByText('Change')).toBeOnTheScreen();
  });
});
