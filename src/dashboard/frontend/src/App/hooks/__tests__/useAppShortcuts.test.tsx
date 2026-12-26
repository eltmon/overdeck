/**
 * PAN-6143 (WI-10, FR-3) — the G L lens opens the Loop page.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, renderHook } from '@testing-library/react';
import { useShortcutList } from '../../../lib/shortcuts/registry';
import { rememberWorkUrl } from '../../../lib/work/workRoute';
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

// PAN-6510 (D-9): G W opens Work at its last view; the G L/P/B lenses name their Work view.
describe('useAppShortcuts Work lens', () => {
  afterEach(() => {
    sessionStorage.clear();
  });

  it('opens Board on G then W when no Work URL is remembered', () => {
    const a = actions();
    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    press('g');
    press('w');

    expect(a.setActiveTab).toHaveBeenCalledWith('kanban');
  });

  it('opens the last Work view on G then W', () => {
    rememberWorkUrl('/work/loop');
    const a = actions();
    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    press('g');
    press('w');

    expect(a.setActiveTab).toHaveBeenCalledWith('loop');
  });

  it('labels the lenses with their Work view', () => {
    const a = actions();
    const { result, unmount: off } = renderHook(() => {
      useAppShortcuts(a);
      return useShortcutList();
    });
    unmount = off;
    const labels = Object.fromEntries(result.current.map((def) => [def.id, def.label]));

    expect(labels['app.lens-loop']).toBe('Go to Work: Loop');
    expect(labels['app.lens-pipeline']).toBe('Go to Work: List');
    expect(labels['app.lens-board']).toBe('Go to Work: Board');
    expect(labels['app.lens-work']).toBe('Go to Work');
  });
});

// PAN-7374: Ctrl+K pressed before the app listened left an early search box.
describe('useAppShortcuts early search', () => {
  afterEach(() => document.getElementById('pan-early-search')?.remove());

  it('opens the palette for a box that is waiting', () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="pan-early-search" data-scope="conversations"><input></div>');
    const a = actions();

    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    expect(a.setPaletteInitialScope).toHaveBeenCalledWith('conversations');
    expect(a.setIsPaletteOpen).toHaveBeenCalledWith(true);
  });

  it('leaves the palette closed without a box', () => {
    const a = actions();

    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    expect(a.setIsPaletteOpen).not.toHaveBeenCalled();
  });
});
