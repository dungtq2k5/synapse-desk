import { useNotificationsControllerUnreadCountV1 } from '@synapsedesk/api-client';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { BottomTabBarProps } from 'expo-router/js-tabs';
import { badgeText, destinationOf, NavBar } from './nav-bar';

jest.mock('@synapsedesk/api-client', () => ({
  ...jest.requireActual<object>('@synapsedesk/api-client'),
  useNotificationsControllerUnreadCountV1: jest.fn(),
}));

const unread = (count: number) =>
  jest
    .mocked(useNotificationsControllerUnreadCountV1)
    .mockReturnValue({ data: { data: { count } } } as never);

const NAMES = ['index', 'requests', 'notifications', 'knowledge', 'account'];

/** The bar on `current`, with the tabs' emitter and navigation as mocks. */
async function renderBar(current: string) {
  const emit = jest.fn(() => ({ defaultPrevented: false }));
  const navigateToTab = jest.fn();
  const props = {
    state: {
      index: NAMES.indexOf(current),
      routes: NAMES.map((name) => ({ key: `${name}-key`, name })),
    },
    emitter: { emit },
    navigateToTab,
    insets: { top: 0, right: 0, bottom: 24, left: 0 },
  } as unknown as BottomTabBarProps;
  await render(<NavBar {...props} />);
  return { emit, navigateToTab };
}

beforeEach(() => unread(0));

describe('badgeText', () => {
  it.each([
    [undefined, null],
    [0, null],
    [3, '3'],
    [99, '99'],
    [100, '99+'],
  ])('reads %p as %p', (count, text) => {
    expect(badgeText(count)).toBe(text);
  });
});

describe('NavBar', () => {
  it('shows the five destinations in order, the current one selected', async () => {
    await renderBar('requests');

    expect(screen.getAllByRole('tab').map((tab) => tab.props.testID)).toEqual(
      NAMES.map((name) => `tab-${name}`),
    );
    expect(screen.getByRole('tab', { name: 'My requests' })).toBeSelected();
    expect(screen.getByRole('tab', { name: 'Ask' })).not.toBeSelected();
  });

  it('labels the tabs short, each named with its label in it', async () => {
    await renderBar('index');

    expect(
      screen.getAllByRole('tab').map((tab) => tab.props.accessibilityLabel),
    ).toEqual([
      'Ask',
      'My requests',
      'Alerts, notifications',
      'Knowledge',
      'Account',
    ]);
    for (const label of ['Ask', 'Requests', 'Alerts', 'Knowledge', 'Account']) {
      // They stop growing at 1.15× the font scale, to fit 360 dp.
      expect(screen.getByText(label)).toHaveProp('maxFontSizeMultiplier', 1.15);
    }
  });

  it('counts unread notifications on Notifications only', async () => {
    unread(3);
    await renderBar('index');

    expect(
      screen.getByRole('tab', { name: 'Alerts, notifications, 3 unread' }),
    ).toBeOnTheScreen();
    expect(screen.getAllByText('3')).toHaveLength(1);
  });

  it('opens another destination, and stays on the current one', async () => {
    const { emit, navigateToTab } = await renderBar('index');

    await fireEvent.press(screen.getByRole('tab', { name: 'Knowledge' }));
    expect(emit).toHaveBeenCalledWith({
      type: 'tabPress',
      target: 'knowledge-key',
      canPreventDefault: true,
    });
    expect(navigateToTab).toHaveBeenCalledWith('knowledge-key');

    navigateToTab.mockClear();
    await fireEvent.press(screen.getByRole('tab', { name: 'Ask' }));
    expect(navigateToTab).not.toHaveBeenCalled();
  });

  it('keeps each highlight’s view while its tab isn’t current', async () => {
    await renderBar('index');
    // What it prevents, square corners after a theme change, only a phone shows.
    for (const name of NAMES) {
      expect(screen.getByTestId(`tab-${name}-highlight`)).toHaveProp(
        'collapsable',
        false,
      );
    }
  });

  it('fails loud on a route with no destination', () => {
    expect(() => destinationOf('settings')).toThrow(
      'The tabs have a route with no destination: settings',
    );
  });
});
