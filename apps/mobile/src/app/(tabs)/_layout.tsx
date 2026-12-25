import { Tabs } from 'expo-router/js-tabs';
import { NavBar } from '@/components/shell/nav-bar';
import { announcingScreen } from '@/lib/announce';

/**
 * The five top-level screens, under the app's navigation bar. Each screen
 * draws its own header; a screen pushed over them (a request) covers the bar.
 */
export default function TabsLayout() {
  return (
    <Tabs
      screenOptions={{ headerShown: false }}
      screenLayout={announcingScreen}
      tabBar={(props) => <NavBar {...props} />}
    >
      <Tabs.Screen name="index" />
      <Tabs.Screen name="requests" />
      <Tabs.Screen name="notifications" />
      <Tabs.Screen name="knowledge" />
      <Tabs.Screen name="account" />
    </Tabs>
  );
}
