import { fireEvent, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetShortcutsForTests } from '../../../lib/shortcuts/registry';
import { useAppShortcuts } from '../useAppShortcuts';

// PAN-6056 WI-23: G U opens the Usage page.

afterEach(() => {
  resetShortcutsForTests();
});

describe('useAppShortcuts', () => {
  it('switches to the usage tab on G then U', () => {
    const setActiveTab = vi.fn();
    const hook = renderHook(() => useAppShortcuts({
      isPaletteOpen: false,
      activeTab: 'home',
      openShortcutsSheet: vi.fn(),
      setActiveTab,
      setIsSearchOpen: vi.fn(),
      setIsPaletteOpen: vi.fn(),
      setPaletteInitialScope: vi.fn(),
    }));
    fireEvent.keyDown(window, { key: 'g', code: 'KeyG' });
    fireEvent.keyDown(window, { key: 'u', code: 'KeyU' });
    expect(setActiveTab).toHaveBeenCalledWith('usage');
    hook.unmount();
  });
});
