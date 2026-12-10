import { colorScheme } from 'nativewind';
import { useState } from 'react';
import { readStored, writeStored } from './stored';

/** The person's theme: one of the two, or the phone's own setting. */
export type Theme = 'light' | 'dark' | 'system';

const THEMES: readonly Theme[] = ['light', 'dark', 'system'];
const NAME = 'theme';

/**
 * The saved theme, `system` when none was saved. A file that holds anything
 * else is reported and read as `system`, rather than stopping the app from
 * opening; choosing a theme writes it again.
 */
export function storedTheme(): Theme {
  const value = readStored(NAME);
  if (value === null) return 'system';
  if ((THEMES as readonly string[]).includes(value)) return value as Theme;
  console.warn(`The saved theme is ${JSON.stringify(value)}; using system`);
  return 'system';
}

/**
 * Applies the saved theme. Called once, before the first frame, so nothing
 * draws in the wrong one. (Android draws its splash before any of this runs,
 * so the splash follows the phone's setting.)
 */
export function applyStoredTheme(): void {
  colorScheme.set(storedTheme());
}

/**
 * The theme and the way to change it: the change applies at once and is
 * kept on the phone.
 *
 * @example const [theme, setTheme] = useTheme();
 */
export function useTheme(): [Theme, (theme: Theme) => void] {
  const [theme, setState] = useState(storedTheme);
  const choose = (next: Theme) => {
    writeStored(NAME, next);
    colorScheme.set(next);
    setState(next);
  };
  return [theme, choose];
}
