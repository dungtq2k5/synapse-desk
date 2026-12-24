import { render } from '@testing-library/react-native';
import TabsLayout from '@/app/(tabs)/_layout';
import { announcingScreen } from './announce';

const mockTabs = jest.fn<null, [object]>(() => null);
jest.mock('expo-router/js-tabs', () => ({
  Tabs: Object.assign((props: object) => mockTabs(props), {
    Screen: () => null,
  }),
}));
jest.mock('@/components/shell/nav-bar', () => ({ NavBar: () => null }));

it('the tabs, which stay mounted, each announce only while in front', async () => {
  await render(<TabsLayout />);
  expect(mockTabs).toHaveBeenCalledWith(
    expect.objectContaining({ screenLayout: announcingScreen }),
  );
});
