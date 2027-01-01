/**
 * The lens chords of the app; G L opens Home since the page Loop ended (PAN-8037).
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

// PAN-8315: the first screen shows none of the parts that these keys open.
describe('useAppShortcuts on the first screen', () => {
  it('runs no shortcut while the frame is held back, and all of them after that', () => {
    const a = actions();
    const hook = renderHook(({ held }) => useAppShortcuts({ ...a, held }), { initialProps: { held: true } });
    unmount = hook.unmount;
    const pressAll = () => act(() => {
      for (const init of [{ key: 'k', code: 'KeyK', ctrlKey: true }, { key: 'j', code: 'KeyJ', ctrlKey: true }, { key: '/' }, { key: '?', shiftKey: true }]) {
        fireEvent.keyDown(document.body, init);
      }
    });

    pressAll();
    press('g');
    press('l');
    expect(a.setIsPaletteOpen).not.toHaveBeenCalled();
    expect(a.openShortcutsSheet).not.toHaveBeenCalled();
    expect(a.setActiveTab).not.toHaveBeenCalled();

    hook.rerender({ held: false });
    pressAll();
    expect(a.setIsPaletteOpen).toHaveBeenCalledTimes(3);
    expect(a.openShortcutsSheet).toHaveBeenCalledTimes(1);
  });

  it('removes the search box that Ctrl+K opened before the app was there', () => {
    const box = document.createElement('div');
    box.id = 'pan-early-search';
    document.body.append(box);
    const a = actions({ held: true });
    ({ unmount } = renderHook(() => useAppShortcuts(a)));
    expect(document.getElementById('pan-early-search')).toBeNull();
    expect(a.setIsPaletteOpen).not.toHaveBeenCalled();
  });
});

describe('useAppShortcuts lenses', () => {
  it('opens Home on G then L', () => {
    const a = actions();
    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    press('g');
    press('l');

    expect(a.setActiveTab).toHaveBeenCalledWith('home');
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

// PAN-6510 (D-9): G W opens Work at its last view; the G P/B lenses name their Work view.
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
    rememberWorkUrl('/work/merge');
    const a = actions();
    ({ unmount } = renderHook(() => useAppShortcuts(a)));

    press('g');
    press('w');

    expect(a.setActiveTab).toHaveBeenCalledWith('awaiting-merge');
  });

  it('labels the lenses with their Work view', () => {
    const a = actions();
    const { result, unmount: off } = renderHook(() => {
      useAppShortcuts(a);
      return useShortcutList();
    });
    unmount = off;
    const labels = Object.fromEntries(result.current.map((def) => [def.id, def.label]));

    expect(labels['app.lens-home']).toBe('Go to Home');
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
