import {
  ApiError,
  attachmentsControllerRemoveV1,
  messageFeedbackControllerSubmitV1,
  messageFeedbackControllerWithdrawV1,
  messagesControllerUpdateV1,
  useMessageFeedbackControllerOwnV1,
  type MessageResponseDto,
} from '@synapsedesk/api-client';
import { MAX_MESSAGE_CONTENT_LENGTH } from '@synapsedesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react-native';
import type { ReactNode } from 'react';
import {
  AiFeedback,
  DeleteFileSheet,
  editWindow,
  Editor,
  useBefore,
  useDeleteFile,
} from './message-tools';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  messagesControllerUpdateV1: jest.fn(),
  attachmentsControllerRemoveV1: jest.fn(),
  messageFeedbackControllerSubmitV1: jest.fn(),
  messageFeedbackControllerWithdrawV1: jest.fn(),
  useMessageFeedbackControllerOwnV1: jest.fn(),
}));

const FEEDBACK_KEY = ['/api/v1/messages/ai1/feedback'];

/** A cache, its invalidations recorded, and a wrapper that provides it. */
function cache() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  const invalidate = jest
    .spyOn(queryClient, 'invalidateQueries')
    .mockResolvedValue();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, invalidate, wrapper };
}

const message = (over: Partial<MessageResponseDto> = {}) =>
  ({
    id: 'm1',
    content: 'Is the allowance yearly',
    createdAt: '2026-12-08T09:00:00Z',
    editableUntil: new Date(Date.now() + 10 * 60_000).toISOString(),
    ...over,
  }) as MessageResponseDto;

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

beforeEach(() => jest.clearAllMocks());

describe('useBefore', () => {
  it('turns false the moment the deadline passes', async () => {
    jest.useFakeTimers();
    const until = new Date(Date.now() + 1_000).toISOString();
    const { result } = await renderHook(() => useBefore(until));
    expect(result.current).toBe(true);

    await act(() => jest.advanceTimersByTime(1_100));
    expect(result.current).toBe(false);
    jest.useRealTimers();
  });

  it('is false with no deadline', async () => {
    const { result } = await renderHook(() => useBefore(null));
    expect(result.current).toBe(false);
  });
});

describe('editWindow', () => {
  it.each([
    ['2026-10-10T09:15:00Z', '15 minutes'],
    ['2026-10-10T09:01:00Z', '1 minute'],
  ])('reads a window ending %s as %s', (editableUntil, words) => {
    expect(
      editWindow({ createdAt: '2026-10-10T09:00:00Z', editableUntil }),
    ).toBe(words);
  });
});

describe('Editor', () => {
  async function renderEditor(over: Partial<MessageResponseDto> = {}) {
    const { invalidate, wrapper } = cache();
    const onDone = jest.fn();
    const onCancel = jest.fn();
    await render(
      <Editor
        ticketId="t1"
        message={message(over)}
        onDone={onDone}
        onCancel={onCancel}
      />,
      { wrapper },
    );
    return { invalidate, onDone, onCancel };
  }

  it('saves the trimmed text, reads the thread again, and closes', async () => {
    jest.mocked(messagesControllerUpdateV1).mockResolvedValue({} as never);
    const { invalidate, onDone } = await renderEditor();

    await fireEvent.changeText(
      screen.getByTestId('edit-box'),
      ' Is the allowance yearly or monthly ',
    );
    await act(() => fireEvent.press(screen.getByTestId('save-edit')));
    expect(messagesControllerUpdateV1).toHaveBeenCalledWith('t1', 'm1', {
      content: 'Is the allowance yearly or monthly',
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['/api/v1/tickets/t1/messages'],
    });
    expect(onDone).toHaveBeenCalled();
  });

  it('takes no more than a message holds', async () => {
    await renderEditor();
    expect(screen.getByTestId('edit-box')).toHaveProp(
      'maxLength',
      MAX_MESSAGE_CONTENT_LENGTH,
    );
  });

  it('saves nothing empty', async () => {
    await renderEditor();
    await fireEvent.changeText(screen.getByTestId('edit-box'), '   ');
    expect(screen.getByTestId('save-edit')).toBeDisabled();
  });

  it('says the window passed, in its own minutes, when it did', async () => {
    jest
      .mocked(messagesControllerUpdateV1)
      .mockRejectedValue(new ApiError(403, null));
    const { onDone } = await renderEditor({
      createdAt: '2026-12-08T09:00:00Z',
      editableUntil: '2026-12-08T09:15:00Z',
    });

    await act(() => fireEvent.press(screen.getByTestId('save-edit')));
    expect(
      screen.getByText(
        'You can only edit a message for 15 minutes after sending it.',
      ),
    ).toHaveProp('role', 'alert');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('says why any other save failed, inline', async () => {
    jest
      .mocked(messagesControllerUpdateV1)
      .mockRejectedValue(new Error('offline'));
    await renderEditor();

    await act(() => fireEvent.press(screen.getByTestId('save-edit')));
    expect(
      screen.getByText(
        'Couldn’t save your changes. Check your connection and try again.',
      ),
    ).toBeOnTheScreen();
  });

  it('cancels', async () => {
    const { onCancel } = await renderEditor();
    await fireEvent.press(screen.getByText('Cancel'));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe('AiFeedback', () => {
  const own = jest.mocked(useMessageFeedbackControllerOwnV1);
  const refetch = jest.fn();
  const rated = (feedback: object | null) =>
    own.mockReturnValue({
      data: feedback ? { data: feedback } : undefined,
      refetch,
    } as never);

  async function renderFeedback(cited: boolean) {
    const { queryClient, wrapper } = cache();
    await render(<AiFeedback messageId="ai1" cited={cited} />, { wrapper });
    return queryClient;
  }

  beforeEach(() => rated(null));

  it('asks Helpful?, then for more and whether the sources were right', async () => {
    jest
      .mocked(messageFeedbackControllerSubmitV1)
      .mockResolvedValue({ data: { rating: -1 } } as never);
    const queryClient = await renderFeedback(true);

    await fireEvent.press(screen.getByLabelText('Not helpful'));
    expect(screen.getByLabelText('Not helpful')).toHaveProp(
      'aria-pressed',
      true,
    );
    await fireEvent.changeText(
      screen.getByTestId('feedback-text'),
      ' The policy changed ',
    );
    await fireEvent.press(screen.getByText('No'));
    await act(() => fireEvent.press(screen.getByTestId('send-feedback')));

    expect(messageFeedbackControllerSubmitV1).toHaveBeenCalledWith('ai1', {
      rating: -1,
      feedbackText: 'The policy changed',
      citationAccurate: false,
    });
    expect(queryClient.getQueryData(FEEDBACK_KEY)).toEqual({
      data: { rating: -1 },
    });
  });

  it('asks about sources only when the answer cited some', async () => {
    await renderFeedback(false);
    await fireEvent.press(screen.getByLabelText('Helpful'));
    expect(screen.queryByText('Were the sources right?')).toBeNull();
  });

  it('sends the thumb alone on Skip', async () => {
    jest
      .mocked(messageFeedbackControllerSubmitV1)
      .mockResolvedValue({ data: { rating: 1 } } as never);
    await renderFeedback(true);

    await fireEvent.press(screen.getByLabelText('Helpful'));
    await fireEvent.changeText(screen.getByTestId('feedback-text'), 'Typed');
    await act(() => fireEvent.press(screen.getByText('Skip')));
    expect(messageFeedbackControllerSubmitV1).toHaveBeenCalledWith('ai1', {
      rating: 1,
      feedbackText: undefined,
      citationAccurate: undefined,
    });
  });

  it('puts the thumb back and says why, in one line, when it didn’t send', async () => {
    jest
      .mocked(messageFeedbackControllerSubmitV1)
      .mockRejectedValue(new Error('offline'));
    await renderFeedback(true);

    await fireEvent.press(screen.getByLabelText('Helpful'));
    await act(() => fireEvent.press(screen.getByTestId('send-feedback')));
    expect(
      screen.getByText(
        'Couldn’t send your feedback. Check your connection and try again.',
      ),
    ).toHaveProp('role', 'alert');
    expect(screen.getByLabelText('Helpful')).toHaveProp('aria-pressed', false);
    expect(screen.queryByTestId('feedback-text')).toBeNull();
  });

  it('thanks once rated, with Change prefilled and Remove', async () => {
    rated({ rating: 1, feedbackText: 'Spot on', citationAccurate: true });
    jest
      .mocked(messageFeedbackControllerWithdrawV1)
      .mockResolvedValue({} as never);
    await renderFeedback(true);

    expect(screen.getByText('Thanks for your feedback.')).toBeOnTheScreen();
    await fireEvent.press(screen.getByText('Change'));
    expect(screen.getByTestId('feedback-text')).toHaveProp('value', 'Spot on');
    expect(screen.getByLabelText('Helpful')).toHaveProp('aria-pressed', true);
    expect(screen.getByRole('radio', { name: 'Yes' })).toBeChecked();
  });

  it('removes the rating, and says when it couldn’t', async () => {
    rated({ rating: 1, feedbackText: null, citationAccurate: null });
    const withdraw = jest.mocked(messageFeedbackControllerWithdrawV1);
    withdraw.mockRejectedValueOnce(new Error('offline'));
    await renderFeedback(false);

    await act(() => fireEvent.press(screen.getByText('Remove')));
    expect(
      screen.getByText(
        'Couldn’t remove your feedback. Check your connection and try again.',
      ),
    ).toBeOnTheScreen();

    withdraw.mockResolvedValueOnce({} as never);
    await act(() => fireEvent.press(screen.getByText('Remove')));
    expect(withdraw).toHaveBeenLastCalledWith('ai1');
    expect(refetch).toHaveBeenCalled();
  });
});

describe('deleting a file', () => {
  const receipt = {
    id: 'f1',
    fileName: 'receipt.pdf',
    messageId: 'm1',
  } as never;

  it('deletes it and reads the thread again', async () => {
    jest.mocked(attachmentsControllerRemoveV1).mockResolvedValue(undefined);
    const { invalidate, wrapper } = cache();
    const { result } = await renderHook(
      () => useDeleteFile('/api/v1/tickets/t1/messages'),
      { wrapper },
    );
    await act(() => result.current(receipt));
    expect(attachmentsControllerRemoveV1).toHaveBeenCalledWith('f1');
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['/api/v1/tickets/t1/messages'],
    });
  });

  it('says why it couldn’t, inline, and stays open', async () => {
    const onClose = jest.fn();
    const onConfirm = jest.fn().mockRejectedValue(new Error('offline'));
    await render(
      <DeleteFileSheet
        attachment={receipt}
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );

    await act(() => fireEvent.press(screen.getByTestId('delete-file')));
    expect(
      screen.getByText(
        'Couldn’t delete receipt.pdf. Check your connection and try again.',
      ),
    ).toHaveProp('role', 'alert');
    expect(onClose).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText('Cancel'));
    expect(onClose).toHaveBeenCalled();
  });
});
