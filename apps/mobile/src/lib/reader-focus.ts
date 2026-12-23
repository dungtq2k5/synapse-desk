import { AccessibilityInfo, type HostInstance } from 'react-native';

/**
 * Moves the screen reader to `target`, when it's on screen. Without a screen
 * reader nothing happens, and the keyboard never opens.
 *
 * @example focusReader(stop.current)
 */
export function focusReader(target: HostInstance | null): void {
  if (target) AccessibilityInfo.sendAccessibilityEvent(target, 'focus');
}
