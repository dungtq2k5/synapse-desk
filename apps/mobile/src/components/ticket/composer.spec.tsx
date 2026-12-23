import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { ApiError, customFetch } from '@synapsedesk/api-client';
import { getDocumentAsync } from 'expo-document-picker';
import { Composer } from './composer';

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
// On screen until it unmounts.
const mockNavigation = { getState: () => ({ type: 'stack' }) };
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useFocusEffect: (effect: () => () => void) =>
    jest
      .requireActual<typeof import('react')>('react')
      .useEffect(effect, [effect]),
}));
jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  customFetch: jest.fn(),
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

describe('Composer dictation', () => {
  let time = Date.now();
  /** Presses `after` ms past the last press: by default no double tap. */
  const press = async (id: string, after = 1_000) => {
    time += after;
    const now = jest.spyOn(Date, 'now').mockReturnValue(time);
    await fireEvent.press(screen.getByTestId(id));
    await act(() => new Promise((done) => setTimeout(done, 0)));
    now.mockRestore();
  };

  it('puts what was said in the box, unsent and with no typing signal', async () => {
    jest.mocked(customFetch).mockResolvedValue({ data: { text: 'Thanks!' } });
    const onSend = jest.fn();
    const onTyping = jest.fn();
    await render(
      <Composer onSend={onSend} onTyping={onTyping} presign={jest.fn()} />,
    );
    await press('dictate');
    expect(screen.getByTestId('stop-recording')).toBeOnTheScreen();
    expect(screen.getByTestId('attach')).toBeDisabled();
    for (const id of ['send', 'dictate']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    expect(screen.getByTestId('reply')).toHaveProp('editable', false);

    await press('stop-recording');
    expect(screen.getByTestId('reply')).toHaveProp('value', 'Thanks!');
    expect(screen.getByTestId('reply')).toHaveProp('editable', true);
    expect(onSend).not.toHaveBeenCalled();
    expect(onTyping).not.toHaveBeenCalled();
    const [, init] = jest.mocked(customFetch).mock.calls[0] ?? [];
    expect((init?.body as FormData).get('surface')).toBe('TICKET_REPLY');
  });

  it('sending the reply takes a dictation’s alert with it', async () => {
    jest
      .mocked(customFetch)
      .mockRejectedValue(
        new ApiError(503, { error: 'Voice transcription is busy!' }),
      );
    await render(
      <Composer onSend={jest.fn()} onTyping={jest.fn()} presign={jest.fn()} />,
    );
    await press('dictate');
    await press('stop-recording');
    expect(screen.getByText('Try again')).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('reply'), 'Typed instead');
    await press('send');
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it.each([
    ['a double tap on Cancel', false],
    ['Cancel tapped as the words arrive', true],
  ])('%s sends nothing, and Send works after', async (_, arrives) => {
    let answer: (value: unknown) => void = () => undefined;
    jest
      .mocked(customFetch)
      .mockReturnValue(new Promise((done) => (answer = done)));
    const onSend = jest.fn();
    await render(
      <Composer onSend={onSend} onTyping={jest.fn()} presign={jest.fn()} />,
    );
    await fireEvent.changeText(screen.getByTestId('reply'), 'Unfinished');
    await press('dictate');
    await press('stop-recording');
    if (arrives) {
      const now = jest.spyOn(Date, 'now').mockReturnValue(time);
      await act(() => Promise.resolve(answer({ data: { text: 'words' } })));
      now.mockRestore();
    } else await press('cancel-dictation');
    await press('send', 499);
    expect(onSend).not.toHaveBeenCalled();
    await press('send', 1);
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});
