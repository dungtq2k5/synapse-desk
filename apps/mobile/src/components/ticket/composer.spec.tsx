import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { getDocumentAsync } from 'expo-document-picker';
import { Composer } from './composer';

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  // Confirmed at upload: the path it answers is what the send carries.
  ticketsControllerConfirmAttachmentUploadV1: jest.fn(
    ({ objectPath }: { objectPath: string }) =>
      Promise.resolve({
        success: true,
        data: { objectPath: objectPath.replace('/', '/confirmed/') },
      }),
  ),
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const SIGNED = {
  uploadUrl: 'https://storage.test/u',
  uploadMethod: 'PUT' as const,
  uploadHeaders: { 'Content-Type': 'image/jpeg' },
  objectPath: 'messages/receipt.jpg',
  expiresAt: '2026-12-08T10:00:00Z',
};

/** Picks `count` photos-as-files through the sheet's Files. */
async function attach(count: number) {
  jest.mocked(getDocumentAsync).mockResolvedValue({
    canceled: false,
    assets: Array.from({ length: count }, (_, n) => ({
      uri: `file:///cache/${n}.jpg`,
      name: n === 0 ? 'receipt.jpg' : `${n}.jpg`,
      mimeType: 'image/jpeg',
      size: 1_887_437,
    })),
  } as never);
  await fireEvent.press(screen.getByTestId('attach'));
  await act(() => fireEvent.press(screen.getByText('Files')));
}

beforeEach(() => jest.clearAllMocks());

describe('Composer', () => {
  it('takes a reply up to the server’s 20,000 characters', async () => {
    await render(
      <Composer onSend={jest.fn()} onTyping={jest.fn()} presign={jest.fn()} />,
    );
    expect(screen.getByTestId('reply')).toHaveProp('maxLength', 20_000);
  });

  it('sends the reply with its files, then empties both', async () => {
    const onSend = jest.fn();
    const presign = jest.fn().mockResolvedValue(SIGNED);
    await render(
      <Composer onSend={onSend} onTyping={jest.fn()} presign={presign} />,
    );

    await attach(1);
    expect(screen.getByLabelText('Remove receipt.jpg')).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('reply'), ' Here it is ');
    await fireEvent.press(screen.getByTestId('send'));

    expect(onSend).toHaveBeenCalledWith('Here it is', [
      { objectPath: 'messages/confirmed/receipt.jpg', fileName: 'receipt.jpg' },
    ]);
    expect(screen.queryByLabelText('Remove receipt.jpg')).toBeNull();
    expect(screen.getByTestId('reply')).toHaveProp('value', '');
  });

  it('holds Send while a file uploads', async () => {
    const presign = jest.fn().mockReturnValue(new Promise(() => undefined));
    await render(
      <Composer onSend={jest.fn()} onTyping={jest.fn()} presign={presign} />,
    );
    await fireEvent.changeText(screen.getByTestId('reply'), 'Here it is');
    await attach(1);
    expect(screen.getByTestId('send')).toBeDisabled();
  });

  it('says when it holds five files, and attaches no more', async () => {
    const presign = jest.fn().mockResolvedValue(SIGNED);
    await render(
      <Composer onSend={jest.fn()} onTyping={jest.fn()} presign={presign} />,
    );
    await attach(5);
    expect(
      screen.getByText('5 of 5 files. Remove one to attach another.'),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('attach')).toBeDisabled();
  });
});
