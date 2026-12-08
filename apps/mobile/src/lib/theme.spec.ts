import { colorScheme } from 'nativewind';
import { act, renderHook } from '@testing-library/react-native';
import { applyStoredTheme, storedTheme, useTheme } from './theme';

jest.mock('nativewind', () => ({ colorScheme: { set: jest.fn() } }));
const { mockFiles } = jest.requireMock<{ mockFiles: Map<string, string> }>(
  'expo-file-system',
);

beforeEach(() => {
  jest.clearAllMocks();
  mockFiles.clear();
});

describe('the theme', () => {
  it('follows the phone until one is chosen', () => {
    expect(storedTheme()).toBe('system');
  });

  it.each(['light', 'dark', 'system'])('reads a saved %s', (theme) => {
    mockFiles.set('theme', theme);
    expect(storedTheme()).toBe(theme);
  });

  it('reports a file it can’t read, and follows the phone', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockFiles.set('theme', 'purple');

    expect(storedTheme()).toBe('system');
    expect(warn).toHaveBeenCalledWith(
      'The saved theme is "purple"; using system',
    );
    warn.mockRestore();
  });

  it('applies the saved one at launch', () => {
    mockFiles.set('theme', 'dark');
    applyStoredTheme();
    expect(colorScheme.set).toHaveBeenCalledWith('dark');
  });

  it('applies a choice at once and keeps it on the phone', async () => {
    const { result } = await renderHook(() => useTheme());
    expect(result.current[0]).toBe('system');

    await act(() => result.current[1]('light'));
    expect(result.current[0]).toBe('light');
    expect(colorScheme.set).toHaveBeenCalledWith('light');
    expect(mockFiles.get('theme')).toBe('light');
  });
});
