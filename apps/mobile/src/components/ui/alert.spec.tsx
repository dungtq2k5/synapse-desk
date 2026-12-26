import { act, render, screen } from '@testing-library/react-native';
import { CircleAlertIcon } from 'lucide-react-native';
import { AccessibilityInfo, Pressable, Text } from 'react-native';
import { RetryAlert } from '@/components/auth/retry-alert';
import { Alert, AlertDescription, AlertText, AlertTitle } from './alert';

const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
/** What a screen reader was told, in order. */
const heard = () => announce.mock.calls.map(([words]) => words);

beforeEach(() => {
  announce.mockReset().mockImplementation(() => undefined);
});
afterEach(() => jest.useRealTimers());

const alert = (props: Partial<React.ComponentProps<typeof Alert>>) => (
  <Alert icon={CircleAlertIcon} {...props}>
    <AlertTitle>Couldn’t load</AlertTitle>
    <AlertDescription>Try again in a moment.</AlertDescription>
    <Pressable onPress={() => undefined}>
      <Text>Try again</Text>
    </Pressable>
  </Alert>
);

describe('Alert', () => {
  it('says an error: its title and description, not its buttons', async () => {
    await render(alert({ variant: 'destructive' }));
    expect(heard()).toEqual(['Couldn’t load. Try again in a moment.']);
  });

  it.each(['info', 'success', 'warning', 'default'] as const)(
    'says one that is %s only when it’s asked to',
    async (variant) => {
      const view = await render(alert({ variant }));
      expect(heard()).toEqual([]);
      await view.unmount();
      await render(alert({ variant, announce: true }));
      expect(heard()).toEqual(['Couldn’t load. Try again in a moment.']);
    },
  );
});

describe('AlertText', () => {
  it('says its words, and says them again only when they change', async () => {
    const view = await render(<AlertText>Too short.</AlertText>);
    await view.rerender(<AlertText className="text-xs">Too short.</AlertText>);
    expect(heard()).toEqual(['Too short.']);
    await view.rerender(<AlertText>Too long.</AlertText>);
    expect(heard()).toEqual(['Too short.', 'Too long.']);
    expect(screen.getByRole('alert')).toHaveTextContent('Too long.');
  });
});

describe('RetryAlert', () => {
  it('says its wait once, though the minutes shown go on falling', async () => {
    jest.useFakeTimers();
    await render(
      <RetryAlert title="Slow down" what="this is paused" seconds={120} />,
    );
    expect(screen.getByText(/Try again in 2 minutes\./)).toBeOnTheScreen();
    for (let second = 0; second < 61; second += 1)
      await act(() => jest.advanceTimersByTime(1000));
    expect(screen.getByText(/Try again in 1 minute\./)).toBeOnTheScreen();
    expect(heard()).toEqual([
      'Slow down. For your security, this is paused. Try again in 2 minutes.',
    ]);
  });

  it('says one without a wait', async () => {
    await render(<RetryAlert title="" what="" seconds={null} />);
    expect(heard()).toEqual([
      'Too many attempts. For your security, this is paused. Wait a few minutes, then try again.',
    ]);
  });
});
