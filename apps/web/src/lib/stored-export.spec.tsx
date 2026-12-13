import { act, renderHook } from '@testing-library/react';
import { useStoredExport } from './stored-export';

describe('useStoredExport', () => {
  beforeEach(() => localStorage.clear());

  it('keeps a value under its key, and every hook on the key sees it', () => {
    const first = renderHook(() => useStoredExport<{ id: string }>('export:a'));
    const second = renderHook(() =>
      useStoredExport<{ id: string }>('export:a'),
    );
    const other = renderHook(() => useStoredExport<{ id: string }>('export:b'));

    act(() => first.result.current[1]({ id: 'job-1' }));

    expect(first.result.current[0]).toEqual({ id: 'job-1' });
    expect(second.result.current[0]).toEqual({ id: 'job-1' });
    expect(other.result.current[0]).toBeNull();
    expect(localStorage.getItem('export:a')).toBe('{"id":"job-1"}');
  });

  it('forgets a value set to none', () => {
    const { result } = renderHook(() =>
      useStoredExport<{ id: string }>('export:a'),
    );
    act(() => result.current[1]({ id: 'job-1' }));

    act(() => result.current[1](null));

    expect(result.current[0]).toBeNull();
    expect(localStorage.getItem('export:a')).toBeNull();
  });

  it('follows a change made in another tab', () => {
    const { result } = renderHook(() =>
      useStoredExport<{ id: string }>('export:a'),
    );

    act(() => {
      localStorage.setItem('export:a', '{"id":"job-2"}');
      globalThis.dispatchEvent(
        new StorageEvent('storage', { key: 'export:a' }),
      );
    });

    expect(result.current[0]).toEqual({ id: 'job-2' });
  });

  it('reads a stored value it can’t parse as none', () => {
    localStorage.setItem('export:a', '{not json');

    const { result } = renderHook(() => useStoredExport('export:a'));

    expect(result.current[0]).toBeNull();
  });

  it('stops listening once unmounted', () => {
    const add = jest.spyOn(globalThis, 'addEventListener');
    const remove = jest.spyOn(globalThis, 'removeEventListener');
    const { unmount } = renderHook(() => useStoredExport('export:a'));
    const added = add.mock.calls.map(([type]) => type);

    unmount();

    expect(added).toEqual(expect.arrayContaining(['storage', 'export:a']));
    expect(remove.mock.calls.map(([type]) => type)).toEqual(
      expect.arrayContaining(['storage', 'export:a']),
    );
    add.mockRestore();
    remove.mockRestore();
  });
});
