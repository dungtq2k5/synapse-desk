import {
  ApiError,
  ticketsControllerCreateV1,
  ticketsControllerPresignOpeningAttachmentV1,
} from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { getDocumentAsync } from 'expo-document-picker';
import { router } from 'expo-router';
import { AccessibilityInfo } from 'react-native';
import { FILE_HINT } from '@synapsedesk/client-logic';
import { NewTicketForm } from './new-ticket-form';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  ticketsControllerCreateV1: jest.fn(),
  ticketsControllerPresignOpeningAttachmentV1: jest.fn(),
  // Confirmed at upload: the path it answers is what the send carries.
  ticketsControllerConfirmAttachmentUploadV1: jest.fn(
    ({ objectPath }: { objectPath: string }) =>
      Promise.resolve({
        success: true,
        data: { objectPath: objectPath.replace('/', '/confirmed/') },
      }),
  ),
}));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
let mockId = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `uuid-${++mockId}` }));
jest.mock('expo-router', () => ({
  router: { replace: jest.fn(), back: jest.fn(), navigate: jest.fn() },
}));
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<object>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const create = jest.mocked(ticketsControllerCreateV1);

async function renderForm() {
  const queryClient = new QueryClient();
  const invalidate = jest
    .spyOn(queryClient, 'invalidateQueries')
    .mockResolvedValue();
  await render(
    <QueryClientProvider client={queryClient}>
      <NewTicketForm />
    </QueryClientProvider>,
  );
  return { invalidate };
}

const fill = async (title: string, description: string) => {
  await fireEvent.changeText(screen.getByTestId('new-title'), title);
  await fireEvent.changeText(
    screen.getByTestId('new-description'),
    description,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  mockId = 0;
});

describe('NewTicketForm', () => {
  it('counts each field against its limit from contracts', async () => {
    await renderForm();
    expect(screen.getByText('0/255')).toHaveStyle({
      fontVariant: ['tabular-nums'],
    });
    expect(screen.getByText('0/20,000')).toBeOnTheScreen();
    expect(screen.getByTestId('new-title')).toHaveProp('maxLength', 255);
    expect(screen.getByTestId('new-description')).toHaveProp(
      'maxLength',
      20_000,
    );

    await fill('Charger', 'Broken');
    expect(screen.getByText('7/255')).toBeOnTheScreen();
    expect(screen.getByText('6/20,000')).toBeOnTheScreen();
  });

  it('says a count aloud once near the limit and once at it, not at each key', async () => {
    const said = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibility')
      .mockImplementation(() => undefined);
    await renderForm();
    for (const length of [229, 230, 231, 254, 255])
      await fireEvent.changeText(
        screen.getByTestId('new-title'),
        'a'.repeat(length),
      );
    expect(said.mock.calls).toEqual([['230/255'], ['255/255']]);
    said.mockRestore();
  });

  it('asks for a title of 3 characters and a description before sending', async () => {
    await renderForm();
    await fill('  ab ', '   ');
    await fireEvent.press(screen.getByTestId('create-ticket'));

    expect(
      screen.getByText('Enter a title of at least 3 characters.'),
    ).toBeOnTheScreen();
    expect(screen.getByText('Describe what you need.')).toBeOnTheScreen();
    expect(create).not.toHaveBeenCalled();
  });

  it('creates it trimmed, refreshes the lists, and opens it in the form’s place', async () => {
    create.mockResolvedValue({
      data: { id: 't185', ticketNumber: 185, skippedAttachments: [] },
    } as never);
    const { invalidate } = await renderForm();
    await fill('  Laptop charger ', ' It stopped charging. ');

    await act(() => fireEvent.press(screen.getByTestId('create-ticket')));
    expect(create).toHaveBeenCalledWith({
      title: 'Laptop charger',
      description: 'It stopped charging.',
      attachments: [],
      clientRequestId: 'uuid-1',
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['/api/v1/tickets'] });
    expect(router.replace).toHaveBeenCalledWith('/tickets/t185');
  });

  it('says when to try again after too many, keeping the text', async () => {
    create.mockRejectedValue(new ApiError(429, null, 125));
    await renderForm();
    await fill('Laptop charger', 'It stopped charging.');

    await act(() => fireEvent.press(screen.getByTestId('create-ticket')));
    expect(screen.getByText('Too many new tickets')).toBeOnTheScreen();
    expect(
      screen.getByText(
        'You’ve created several tickets in a short time. Try again in 3 minutes.',
      ),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('new-title')).toHaveProp(
      'value',
      'Laptop charger',
    );
    expect(screen.getByTestId('create-ticket')).toBeEnabled();
  });

  it('says it couldn’t create it, keeping the text, without retrying a refusal', async () => {
    create.mockRejectedValue(new ApiError(400, null));
    await renderForm();
    await fill('Laptop charger', 'It stopped charging.');

    await act(() => fireEvent.press(screen.getByTestId('create-ticket')));
    expect(screen.getByText('Couldn’t create your ticket')).toBeOnTheScreen();
    expect(screen.getByTestId('new-description')).toHaveProp(
      'value',
      'It stopped charging.',
    );
    expect(router.replace).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  describe('when a create gets no answer', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    /** Lets `sendQuestion`'s waits pass. */
    const waitOut = (ms: number) =>
      act(() => jest.advanceTimersByTimeAsync(ms));

    it('sends it again with the same id, and opens what the retry made', async () => {
      create
        .mockRejectedValueOnce(new TypeError('Network request failed'))
        .mockResolvedValueOnce({
          data: { id: 't186', ticketNumber: 186, skippedAttachments: [] },
        } as never);
      await renderForm();
      await fill('Laptop charger', 'It stopped charging.');

      await fireEvent.press(screen.getByTestId('create-ticket'));
      await waitOut(1_000);
      expect(router.replace).toHaveBeenCalledWith('/tickets/t186');
      expect(create.mock.calls.map(([body]) => body.clientRequestId)).toEqual([
        'uuid-1',
        'uuid-1',
      ]);
    });

    it('says the request is still being sent past the last retry, linking My requests, and keeps its id for the next try', async () => {
      create.mockRejectedValue(new ApiError(503, null));
      await renderForm();
      await fill('Laptop charger', 'It stopped charging.');

      await fireEvent.press(screen.getByTestId('create-ticket'));
      await waitOut(15_000);
      expect(create).toHaveBeenCalledTimes(4);
      expect(
        screen.getByText('Your request is still being sent'),
      ).toBeOnTheScreen();
      expect(
        screen.getByText(/\. There’s no need to send it again\./),
      ).toBeOnTheScreen();
      expect(screen.queryByText('Couldn’t create your ticket')).toBeNull();
      expect(
        jest.mocked(AccessibilityInfo.announceForAccessibility),
      ).toHaveBeenCalledWith('Your request is still being sent');
      expect(screen.getByTestId('new-title')).toHaveProp(
        'value',
        'Laptop charger',
      );
      await fireEvent.press(screen.getByRole('link', { name: 'My requests' }));
      expect(router.navigate).toHaveBeenCalledWith('/requests');

      create.mockReset();
      create.mockRejectedValue(new ApiError(400, null));
      await fireEvent.press(screen.getByTestId('create-ticket'));
      await waitOut(0);
      expect(create.mock.calls[0][0].clientRequestId).toBe('uuid-1');
    });

    it('gives a changed request a new id', async () => {
      create.mockRejectedValue(new ApiError(400, null));
      await renderForm();
      await fill('Laptop charger', 'It stopped charging.');
      await fireEvent.press(screen.getByTestId('create-ticket'));
      await waitOut(0);
      await fill('Laptop charger', 'It stopped charging, and it smells.');
      await fireEvent.press(screen.getByTestId('create-ticket'));
      await waitOut(0);

      expect(create.mock.calls.map(([body]) => body.clientRequestId)).toEqual([
        'uuid-1',
        'uuid-2',
      ]);
    });
  });

  it('goes back on Cancel', async () => {
    await renderForm();
    await fireEvent.press(screen.getByText('Cancel'));
    expect(router.back).toHaveBeenCalled();
  });

  it('creates it with the files attached, waiting while one uploads', async () => {
    let signed: (value: unknown) => void = () => undefined;
    jest
      .mocked(ticketsControllerPresignOpeningAttachmentV1)
      .mockReturnValue(new Promise((done) => (signed = done)) as never);
    jest.mocked(getDocumentAsync).mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: 'file:///cache/receipt.pdf',
          name: 'receipt.pdf',
          mimeType: 'application/pdf',
          size: 2048,
        },
      ],
    } as never);
    create.mockResolvedValue({
      data: { id: 't185', ticketNumber: 185, skippedAttachments: [] },
    } as never);
    await renderForm();
    await fill('Laptop charger', 'It stopped charging.');
    expect(screen.getByText(FILE_HINT)).toBeOnTheScreen();

    await fireEvent.press(screen.getByTestId('attach'));
    await act(() => fireEvent.press(screen.getByText('Files')));
    expect(
      screen.getByText('Wait for your files to finish uploading.'),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('create-ticket')).toBeDisabled();

    await act(() =>
      signed({
        data: {
          uploadUrl: 'https://storage.test/u',
          uploadMethod: 'PUT',
          uploadHeaders: { 'Content-Type': 'application/pdf' },
          objectPath: 'openings/receipt.pdf',
          expiresAt: '2026-12-08T10:00:00Z',
        },
      }),
    );
    await act(() => fireEvent.press(screen.getByTestId('create-ticket')));
    expect(create).toHaveBeenCalledWith({
      title: 'Laptop charger',
      description: 'It stopped charging.',
      attachments: [
        {
          objectPath: 'openings/confirmed/receipt.pdf',
          fileName: 'receipt.pdf',
        },
      ],
      clientRequestId: 'uuid-1',
    });
  });
});
