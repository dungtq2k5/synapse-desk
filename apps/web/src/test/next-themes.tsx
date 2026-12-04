'use client';

import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

/**
 * `next-themes` in unit tests: the same `ThemeProvider` and `useTheme`, with
 * the chosen theme held in state, and without the inline `<script>` the real
 * provider renders to set the theme before paint. React reports that script
 * (`console.error`) whenever a test renders it on the client, and a test
 * can't paint. What the app reads (`theme`, `setTheme`) behaves the same.
 */
type ThemeState = {
  theme?: string;
  setTheme: (theme: string) => void;
  themes: string[];
  resolvedTheme?: string;
  systemTheme?: string;
};

const ThemeContext = createContext<ThemeState>({
  setTheme: () => undefined,
  themes: [],
});

export function ThemeProvider({
  children,
  defaultTheme = 'system',
}: {
  children: ReactNode;
  defaultTheme?: string;
  [prop: string]: unknown;
}) {
  const [theme, setTheme] = useState(defaultTheme);
  const value = useMemo(
    () => ({
      theme,
      setTheme,
      themes: ['light', 'dark', 'system'],
      resolvedTheme: theme === 'system' ? 'light' : theme,
      systemTheme: 'light',
    }),
    [theme],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeState {
  return useContext(ThemeContext);
}
