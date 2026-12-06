/**
 * PAN-6143 (WI-10, FR-3) — the G L lens opens the Loop page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, renderHook } from '@testing-library/react';
import { useAppShortcuts, type AppShortcutActions } from '../useAppShortcuts';

function actions(over: Partial<AppShortcutActions> = {}): AppShortcutActions {
  return {
    isPaletteOpen: false,
    activeTab: 'home',
    openShortcutsSheet: vi.fn(),
    setActiveTab: vi.fn(),
    setIsSearchOpen: vi.fn(),
    setIsPaletteOpen: vi.fn(),
    setPaletteInitialScope: vi.fn(),
    ...over,
  };
}

function press(key: string) {
  act(() => {
    fireEvent.keyDown(document.body, { key, code: `Key${key.toUpperCase()}` });
  });
}

let unmount: () => void = () => {};

afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe('useAppShortcuts lenses', () => {
  it('opens the Loop tab on G then L', () => {
    const a = actions();
    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    press('g');
    press('l');

    expect(a.setActiveTab).toHaveBeenCalledWith('loop');
  });

  it('ignores G L while the command palette is open', () => {
    const a = actions({ isPaletteOpen: true });
    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    press('g');
    press('l');

    expect(a.setActiveTab).not.toHaveBeenCalled();
  });

  it('ignores G L typed in a text field', () => {
    const a = actions();
    ({ unmount } = renderHook(() => useAppShortcuts(a)));
    const input = document.createElement('input');
    document.body.appendChild(input);

    act(() => {
      fireEvent.keyDown(input, { key: 'g', code: 'KeyG' });
      fireEvent.keyDown(input, { key: 'l', code: 'KeyL' });
    });

    expect(a.setActiveTab).not.toHaveBeenCalled();
    input.remove();
  });
});
