import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useTheme } from '../../../../../src/dashboard/frontend/src/hooks/useTheme';

import {
  APPEARANCE_KEY,
  installAppearance,
  onAppearanceChange,
  readAppearance,
  resolveAppearance,
  writeAppearance,
  type AppearanceDeps,
} from '../appearance';
import { choosePhoneTheme } from '../phoneTheme';
import type { BarEdge } from '../systemBars';

function fakeDeps(matches: boolean) {
  const listeners = new Set<() => void>();
  const watchers = new Set<(reset: boolean) => void>();
  /** What the page paints below the bars; not measurable unless a test says so. */
  const surfaces: Partial<Record<BarEdge, 'light' | 'dark'>> = {};
  const media: AppearanceDeps['media'] = {
    get matches() {
      return matches;
    },
    addEventListener: (_type, listener) => {
      listeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      listeners.delete(listener);
    },
  };
  const deps: AppearanceDeps = {
    setTheme: vi.fn(),
    setDesignLanguage: vi.fn(),
    setBar: vi.fn(),
    setNative: vi.fn(),
    surface: (edge) => surfaces[edge] ?? null,
    watch: (listener) => {
      watchers.add(listener);
      return () => watchers.delete(listener);
    },
    media,
  };
  const fireChange = (newMatches: boolean) => {
    matches = newMatches;
    for (const listener of listeners) listener();
  };
  /** The app comes back; the system may have changed meanwhile, without a change event. */
  const comeBack = (nowDark = matches) => {
    matches = nowDark;
    for (const watcher of watchers) watcher(true);
  };
  const repaint = () => {
    for (const watcher of watchers) watcher(false);
  };
  return { deps, fireChange, surfaces, comeBack, repaint, watchers };
}

beforeEach(() => {
  localStorage.clear();
});

describe('readAppearance', () => {
  it("reads 'system' when missing or invalid", () => {
    expect(readAppearance()).toBe('system');
    localStorage.setItem(APPEARANCE_KEY, 'not-a-real-appearance');
    expect(readAppearance()).toBe('system');
  });

  it("reads 'system' without throwing when localStorage throws", () => {
    const original = localStorage.getItem;
    localStorage.getItem = () => {
      throw new Error('storage unavailable');
    };
    expect(() => readAppearance()).not.toThrow();
    expect(readAppearance()).toBe('system');
    localStorage.getItem = original;
  });
});

describe('writeAppearance', () => {
  it('persists the value and notifies listeners once', () => {
    const listener = vi.fn();
    const unsubscribe = onAppearanceChange(listener);

    writeAppearance('light');

    expect(localStorage.getItem(APPEARANCE_KEY)).toBe('light');
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

describe('resolveAppearance', () => {
  it.each([
    ['system', true, 'dark'],
    ['system', false, 'light'],
    ['light', true, 'light'],
    ['light', false, 'light'],
    ['dark', true, 'dark'],
    ['dark', false, 'dark'],
  ] as const)('resolveAppearance(%s, %s) -> %s', (appearance, systemDark, expected) => {
    expect(resolveAppearance(appearance, systemDark)).toBe(expected);
  });
});

describe('installAppearance', () => {
  it("ac3: applies setTheme, setBar and setNative for a stored 'light' appearance", () => {
    writeAppearance('light');
    const { deps } = fakeDeps(false);

    installAppearance(deps);

    expect(deps.setTheme).toHaveBeenCalledWith('light');
    expect(deps.setBar).toHaveBeenCalledWith('top', 'light');
    expect(deps.setBar).toHaveBeenCalledWith('bottom', 'light');
    expect(deps.setNative).toHaveBeenCalledWith('light');
  });

  it("ac4: a system-appearance change to dark calls setTheme('dark') when stored appearance is 'system'", () => {
    writeAppearance('system');
    const { deps, fireChange } = fakeDeps(false);

    installAppearance(deps);
    vi.mocked(deps.setTheme).mockClear();

    fireChange(true);

    expect(deps.setTheme).toHaveBeenCalledWith('dark');
  });

  it("ac4: a system-appearance change does not call setTheme('dark') when stored appearance is 'light'", () => {
    writeAppearance('light');
    const { deps, fireChange } = fakeDeps(false);

    installAppearance(deps);
    vi.mocked(deps.setTheme).mockClear();

    fireChange(true);

    expect(deps.setTheme).not.toHaveBeenCalledWith('dark');
  });

  it('ac5: the uninstaller removes the media listener and later writes no longer call setTheme', () => {
    writeAppearance('system');
    const { deps, fireChange } = fakeDeps(false);

    const uninstall = installAppearance(deps);
    uninstall();
    vi.mocked(deps.setTheme).mockClear();

    fireChange(true);
    writeAppearance('dark');

    expect(deps.setTheme).not.toHaveBeenCalled();
  });

  it('PAN-7942: dark to light with the keyboard open changes the page, the status bar and the native bars, and a relaunch keeps it', () => {
    const html = document.documentElement;
    const input = document.body.appendChild(document.createElement('input'));
    input.focus();
    writeAppearance('dark');
    const { deps } = fakeDeps(true);
    deps.setTheme = (theme) => useTheme.getState().setTheme(theme);
    const uninstall = installAppearance(deps);
    expect(html.classList.contains('dark')).toBe(true);

    writeAppearance('light');

    // The class on <html> is the one switch for the shell and for the shared /m screen inside it.
    expect(html.classList.contains('dark')).toBe(false);
    expect(deps.setBar).toHaveBeenCalledWith('top', 'light');
    expect(deps.setBar).toHaveBeenLastCalledWith('bottom', 'light');
    expect(deps.setNative).toHaveBeenLastCalledWith('light');
    expect(document.activeElement).toBe(input);

    uninstall();
    html.classList.add('dark');
    installAppearance(deps)();
    expect(html.classList.contains('dark')).toBe(false);
    input.remove();
  });
});

describe('installAppearance and the interface theme (PAN-7975)', () => {
  it('ac1: a dark header in light mode gets light status icons, and the native controls stay light', () => {
    writeAppearance('light');
    const { deps, surfaces } = fakeDeps(false);
    Object.assign(surfaces, { top: 'light', bottom: 'light' });
    const uninstall = installAppearance(deps);
    vi.mocked(deps.setBar).mockClear();
    vi.mocked(deps.setNative).mockClear();
    vi.mocked(deps.setTheme).mockClear();

    surfaces.top = 'dark';
    choosePhoneTheme('blueprint');

    expect(vi.mocked(deps.setBar).mock.calls).toEqual([['top', 'dark']]);
    expect(deps.setDesignLanguage).toHaveBeenLastCalledWith('blueprint');
    expect(deps.setNative).not.toHaveBeenCalled();
    expect(deps.setTheme).not.toHaveBeenCalled();
    expect(readAppearance()).toBe('light');
    uninstall();
  });

  it('ac1: a page without the header changes the icons, an equal surface does not', () => {
    writeAppearance('light');
    const { deps, surfaces, repaint } = fakeDeps(false);
    Object.assign(surfaces, { top: 'dark', bottom: 'light' });
    const uninstall = installAppearance(deps);
    vi.mocked(deps.setBar).mockClear();

    repaint();
    expect(deps.setBar).not.toHaveBeenCalled();
    surfaces.top = 'light';
    repaint();
    expect(vi.mocked(deps.setBar).mock.calls).toEqual([['top', 'light']]);
    uninstall();
  });

  it('ac1: a return after a turn sets both bars again and keeps the theme; a system change in the background applies', () => {
    writeAppearance('system');
    choosePhoneTheme('kelp');
    const { deps, surfaces, comeBack } = fakeDeps(false);
    Object.assign(surfaces, { top: 'dark', bottom: 'light' });
    const uninstall = installAppearance(deps);
    vi.mocked(deps.setBar).mockClear();
    vi.mocked(deps.setTheme).mockClear();

    comeBack();
    expect(vi.mocked(deps.setBar).mock.calls).toEqual([['top', 'dark'], ['bottom', 'light']]);
    expect(deps.setTheme).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe('kelp');

    surfaces.bottom = 'dark';
    comeBack(true);
    expect(deps.setTheme).toHaveBeenCalledWith('dark');
    expect(deps.setBar).toHaveBeenLastCalledWith('bottom', 'dark');
    expect(document.documentElement.dataset.theme).toBe('kelp');
    uninstall();
  });

  it('the uninstaller ends the theme and page watches', () => {
    const { deps, watchers } = fakeDeps(false);
    installAppearance(deps)();
    vi.mocked(deps.setDesignLanguage).mockClear();
    choosePhoneTheme('iris');
    expect(deps.setDesignLanguage).not.toHaveBeenCalled();
    expect(watchers.size).toBe(0);
  });
});
