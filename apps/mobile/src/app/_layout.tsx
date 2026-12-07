import '../global.css';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

/** The root: the theme's CSS, one stack, and a status bar that follows light and dark. */
export default function RootLayout() {
  return (
    <>
      <Stack screenOptions={{ headerShown: false }} />
      <StatusBar style="auto" />
    </>
  );
}
