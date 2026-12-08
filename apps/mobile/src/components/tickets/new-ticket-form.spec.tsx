import { ApiError, ticketsControllerCreateV1 } from '@synapsedesk/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { router } from 'expo-router';
import { NewTicketForm } from './new-ticket-form';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  ticketsControllerCreateV1: jest.fn(),
}));
jest.mock('expo-router', () => ({
  router: { replace: jest.fn(), back: jest.fn() },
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

beforeEach(() => jest.clearAllMocks());

describe('NewTicketForm', () => {
  it('counts each field against its limit from contracts', async () => {
    await renderForm();
    expect(screen.getByText('0/255')).toBeOnTheScreen();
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
      data: { id: 't185', ticketNumber: 185 },
    } as never);
    const { invalidate } = await renderForm();
    await fill('  Laptop charger ', ' It stopped charging. ');

    await act(() => fireEvent.press(screen.getByTestId('create-ticket')));
    expect(create).toHaveBeenCalledWith({
      title: 'Laptop charger',
      description: 'It stopped charging.',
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

  it('says it couldn’t create it, keeping the text', async () => {
    create.mockRejectedValue(new Error('offline'));
    await renderForm();
    await fill('Laptop charger', 'It stopped charging.');

    await act(() => fireEvent.press(screen.getByTestId('create-ticket')));
    expect(screen.getByText('Couldn’t create your ticket')).toBeOnTheScreen();
    expect(screen.getByTestId('new-description')).toHaveProp(
      'value',
      'It stopped charging.',
    );
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('goes back on Cancel', async () => {
    await renderForm();
    await fireEvent.press(screen.getByText('Cancel'));
    expect(router.back).toHaveBeenCalled();
  });
});
