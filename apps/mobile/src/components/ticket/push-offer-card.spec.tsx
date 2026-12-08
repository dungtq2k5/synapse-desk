import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { getPermissionsAsync } from 'expo-notifications';
import { registerForPush } from '@/lib/push';
import { offerAfterQuestion, offerDue } from '@/lib/push-offer';
import { PushOfferCard } from './push-offer-card';

jest.mock('@/lib/push', () => ({
  registerForPush: jest.fn(() => Promise.resolve(true)),
}));
const { mockFiles } = jest.requireMock<{ mockFiles: Map<string, string> }>(
  'expo-file-system',
);
const permission = (granted: boolean, canAskAgain = true) =>
  jest
    .mocked(getPermissionsAsync)
    .mockResolvedValue({ granted, canAskAgain } as never);

beforeEach(() => {
  jest.clearAllMocks();
  mockFiles.clear();
});

describe('PushOfferCard', () => {
  it('shows nothing until a question makes it due', async () => {
    permission(false);
    await render(<PushOfferCard />);
    expect(screen.queryByTestId('push-offer')).toBeNull();
  });

  it('opens Android’s prompt from "Turn on notifications", and goes for good', async () => {
    permission(false);
    offerAfterQuestion();
    await render(<PushOfferCard />);

    expect(
      await screen.findByText('Get a notification when the team replies'),
    ).toBeOnTheScreen();
    await act(() => fireEvent.press(screen.getByText('Turn on notifications')));
    expect(registerForPush).toHaveBeenCalledWith({ ask: true });
    expect(screen.queryByTestId('push-offer')).toBeNull();
    offerAfterQuestion();
    expect(offerDue()).toBe(false);
  });

  it('goes on "Not now", without asking', async () => {
    permission(false);
    offerAfterQuestion();
    await render(<PushOfferCard />);

    await act(() => fireEvent.press(screen.getByText('Not now')));
    expect(registerForPush).not.toHaveBeenCalled();
    expect(screen.queryByTestId('push-offer')).toBeNull();
    expect(offerDue()).toBe(false);
  });

  it.each([
    ['already allowed', true, true],
    ['refused for good', false, false],
  ])('offers nothing when notifications are %s', async (_, granted, again) => {
    permission(granted, again);
    offerAfterQuestion();
    await render(<PushOfferCard />);

    expect(screen.queryByTestId('push-offer')).toBeNull();
    offerAfterQuestion();
    expect(offerDue()).toBe(false);
  });
});
