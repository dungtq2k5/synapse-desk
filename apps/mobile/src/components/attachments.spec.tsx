import { FILE_HINT } from '@synapsedesk/client-logic';
import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react-native';
import { getCameraPermissionsAsync } from 'expo-image-picker';
import { AppState, Dimensions, Linking, View } from 'react-native';
import {
  pickFiles,
  pickPhotos,
  takePhoto,
  type Attachment,
  type Attachments,
} from '@/lib/attachments';
import { AttachButton, AttachmentList, useAttachPicker } from './attachments';

jest.mock('@/lib/attachments', () => ({
  pickFiles: jest.fn(),
  pickPhotos: jest.fn(),
  takePhoto: jest.fn(),
}));
jest.mock('expo-image-picker', () => ({
  getCameraPermissionsAsync: jest.fn(),
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const item = (over: Partial<Attachment>): Attachment => ({
  key: 'file-1',
  file: {
    uri: 'file:///cache/receipt.pdf',
    name: 'receipt.pdf',
    type: 'application/pdf',
    size: 1_258_291,
  },
  name: 'receipt.pdf',
  state: 'done',
  percent: 0,
  ...over,
});

const files = (over: Partial<Attachments> = {}) =>
  ({
    items: [],
    add: jest.fn(),
    remove: jest.fn(),
    retry: jest.fn(),
    room: 3,
    full: false,
    ...over,
  }) as unknown as Attachments;

const flush = () => act(() => new Promise((done) => setTimeout(done, 0)));

function Picker({ attachments }: { attachments: Attachments }) {
  const attach = useAttachPicker(attachments);
  return (
    <View>
      <AttachButton full={attachments.full} onPress={attach.open} />
      {attach.cameraOff}
      {attach.sheet}
    </View>
  );
}

beforeEach(() => jest.clearAllMocks());

describe('useAttachPicker', () => {
  it('offers Files, Photos and Camera under the limits, and adds what’s picked', async () => {
    const attachments = files();
    const picked = [item({}).file];
    jest.mocked(pickFiles).mockResolvedValue(picked);
    jest.mocked(pickPhotos).mockResolvedValue(picked);
    await render(<Picker attachments={attachments} />);

    await fireEvent.press(screen.getByLabelText('Attach files'));
    // The sheet is named as its button is.
    const sheet = screen
      .getAllByLabelText('Attach files')
      .find((node) => node.props.role === 'dialog')!;
    expect(within(sheet).getByText(FILE_HINT)).toBeOnTheScreen();
    await fireEvent.press(within(sheet).getByText('Files'));
    await flush();
    expect(attachments.add).toHaveBeenCalledWith(picked);

    await fireEvent.press(screen.getByTestId('attach'));
    await fireEvent.press(screen.getByText('Photos'));
    await flush();
    expect(pickPhotos).toHaveBeenCalledWith(3);
    expect(attachments.add).toHaveBeenCalledTimes(2);
  });

  it('says the camera is off, with Android settings, until it’s allowed', async () => {
    jest.mocked(takePhoto).mockResolvedValue('denied');
    const openSettings = jest
      .spyOn(Linking, 'openSettings')
      .mockResolvedValue(undefined);
    let onChange: Parameters<typeof AppState.addEventListener>[1] = () =>
      undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, then) => {
      onChange = then;
      return { remove: jest.fn() };
    });
    await render(<Picker attachments={files()} />);

    await fireEvent.press(screen.getByTestId('attach'));
    await fireEvent.press(screen.getByText('Camera'));
    await flush();
    expect(screen.getByText('Camera access is off')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'To take a photo here, allow the camera in Android settings. You can still attach a photo from Photos.',
      ),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Open Android settings'));
    expect(openSettings).toHaveBeenCalled();

    jest
      .mocked(getCameraPermissionsAsync)
      .mockResolvedValue({ granted: false } as never);
    await act(() => onChange('active'));
    await flush();
    expect(screen.getByText('Camera access is off')).toBeOnTheScreen();

    jest
      .mocked(getCameraPermissionsAsync)
      .mockResolvedValue({ granted: true } as never);
    await act(() => onChange('active'));
    await flush();
    expect(screen.queryByText('Camera access is off')).toBeNull();
  });

  it('is off once the message holds five files', async () => {
    await render(<Picker attachments={files({ full: true })} />);
    expect(screen.getByTestId('attach')).toBeDisabled();
  });
});

describe('AttachmentList', () => {
  it('shows each file’s progress or problem, with Retry and Remove', async () => {
    const attachments = files({
      items: [
        item({ key: 'a', state: 'uploading', percent: 40 }),
        item({ key: 'b', name: 'b.pdf', state: 'failed' }),
        item({
          key: 'c',
          name: 'scan.pdf',
          state: 'too-large',
          file: { ...item({}).file, size: 11_534_531 },
        }),
        item({ key: 'd', name: 'tool.exe', state: 'unsupported' }),
        item({ key: 'e', name: 'done.pdf' }),
      ],
    });
    await render(<AttachmentList files={attachments} />);

    expect(screen.getByText('Uploading… 40%')).toBeOnTheScreen();
    // A name too long for the row: one line, shortened in the middle.
    expect(screen.getByText('b.pdf')).toHaveProp('numberOfLines', 1);
    expect(screen.getByText('b.pdf')).toHaveProp('ellipsizeMode', 'middle');
    // Room for Android's ellipsis, which draws past its box, growing with the
    // font (Jest's window has fontScale 2).
    const { fontScale } = Dimensions.get('window');
    expect(fontScale).not.toBe(1);
    expect(screen.getByText('b.pdf')).toHaveStyle({
      marginRight: 6 * fontScale,
    });
    expect(screen.getByText('b.pdf').props.className).toContain(
      'overflow-visible',
    );
    expect(screen.getByText('Upload failed.')).toBeOnTheScreen();
    expect(
      screen.getByText('11.0 MB is over the 10 MB limit.'),
    ).toBeOnTheScreen();
    expect(
      screen.getByText('This file type isn’t supported.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('1.2 MB')).toBeOnTheScreen();

    await fireEvent.press(screen.getByText('Retry'));
    expect(attachments.retry).toHaveBeenCalledWith('b');
    await fireEvent.press(screen.getByLabelText('Remove scan.pdf'));
    expect(attachments.remove).toHaveBeenCalledWith('c');
  });

  it('shows the reason a file was refused in place of "Upload failed.", still with Retry', async () => {
    const attachments = files({
      items: [
        item({
          key: 'b',
          name: 'photo.png',
          state: 'failed',
          reason: 'File content does not match its declared type!',
        }),
      ],
    });
    await render(<AttachmentList files={attachments} />);

    expect(
      screen.getByText('File content does not match its declared type!'),
    ).toBeOnTheScreen();
    expect(screen.queryByText('Upload failed.')).toBeNull();
    await fireEvent.press(screen.getByText('Retry'));
    expect(attachments.retry).toHaveBeenCalledWith('b');
  });
});
