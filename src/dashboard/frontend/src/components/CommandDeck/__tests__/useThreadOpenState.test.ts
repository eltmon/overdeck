/**
 * PAN-7110 WI-5: the list's open and closed state (D-4, D-5, D-8).
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GROUPS_COLLAPSED_STORAGE_KEY, useThreadOpenState } from '../useThreadOpenState';

const stored = () => JSON.parse(localStorage.getItem(GROUPS_COLLAPSED_STORAGE_KEY) ?? '[]') as string[];

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('useThreadOpenState', () => {
  it('reads names already stored as closed, whatever the default', () => {
    localStorage.setItem(GROUPS_COLLAPSED_STORAGE_KEY, JSON.stringify(['root-a']));
    const { result } = renderHook(() => useThreadOpenState());
    expect(result.current.isOpen('root-a', true)).toBe(false);
    expect(result.current.isOpen('root-b', true)).toBe(true);
    expect(result.current.isOpen('root-b', false)).toBe(false);
  });

  it('persists a closed nested member in the same key beside the names already stored', () => {
    localStorage.setItem(GROUPS_COLLAPSED_STORAGE_KEY, JSON.stringify(['root-a']));
    const { result, unmount } = renderHook(() => useThreadOpenState());
    act(() => result.current.toggle('member-2', true));
    expect(result.current.isOpen('member-2', true)).toBe(false);
    expect(stored()).toEqual(['root-a', 'member-2']);
    unmount();
    const reloaded = renderHook(() => useThreadOpenState());
    expect(reloaded.result.current.isOpen('member-2', true)).toBe(false);
    expect(reloaded.result.current.isOpen('root-a', true)).toBe(false);
  });

  it('opens a group against its default for this session only', () => {
    const { result, unmount } = renderHook(() => useThreadOpenState());
    act(() => result.current.toggle('lanes-root', false));
    expect(result.current.isOpen('lanes-root', false)).toBe(true);
    expect(stored()).toEqual([]);
    unmount();
    expect(renderHook(() => useThreadOpenState()).result.current.isOpen('lanes-root', false)).toBe(false);
  });

  it('keeps an opened archived line out of localStorage, and closed after a remount', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const { result, unmount } = renderHook(() => useThreadOpenState());
    act(() => result.current.toggleArchived('parent'));
    expect(result.current.archivedOpen.has('parent')).toBe(true);
    expect(setItem).not.toHaveBeenCalled();
    act(() => result.current.toggleArchived('parent'));
    expect(result.current.archivedOpen.has('parent')).toBe(false);
    act(() => result.current.toggleArchived('parent'));
    unmount();
    expect(renderHook(() => useThreadOpenState()).result.current.archivedOpen.has('parent')).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
  });
});
