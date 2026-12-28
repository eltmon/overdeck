import { BUILTIN_COLOR_THEMES, DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGES, effectiveTerminalPalette, type ColorTheme } from '@overdeck/contracts';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useColorTheme } from '../useColorTheme';
import { useDesignLanguage } from '../useDesignLanguage';
import { useTerminalPalette } from '../useTerminalPalette';

const BUILTINS = { light: BUILTIN_COLOR_THEMES['overdeck-light'], dark: BUILTIN_COLOR_THEMES['overdeck-dark'] };
const AYU: ColorTheme = { id: 'ayu-dark', name: 'Ayu Dark', type: 'dark', builtin: false, terminal: { background: '#0d1017' } };

describe('useTerminalPalette (PAN-7134)', () => {
  beforeEach(() => {
    useColorTheme.setState({ active: BUILTINS });
    useDesignLanguage.setState({ designLanguage: 'broadsheet' });
  });

  it.each(['light', 'dark'] as const)('gives Blueprint its own %s palette with a built-in color theme', (mode) => {
    useDesignLanguage.setState({ designLanguage: 'blueprint' });
    expect(renderHook(() => useTerminalPalette(mode)).result.current).toBe(DESIGN_LANGUAGES.blueprint.terminal[mode]);
  });

  it.each(['light', 'dark'] as const)('keeps a custom %s palette while switching dashboard themes', (mode) => {
    const custom: ColorTheme = mode === 'dark' ? AYU : {
      id: 'paper', name: 'Paper', type: 'light', builtin: false, terminal: { background: '#faf9f5' },
    };
    useColorTheme.setState({ active: { ...BUILTINS, [mode]: custom } });
    const { result } = renderHook(() => useTerminalPalette(mode));
    const palette = result.current;
    expect(palette).toEqual(effectiveTerminalPalette(custom));
    for (const designLanguage of DESIGN_LANGUAGE_IDS) {
      act(() => useDesignLanguage.setState({ designLanguage }));
      expect(result.current, designLanguage).toBe(palette);
    }
  });

  it('follows a theme change, and returns the same object until one happens', () => {
    const { result, rerender } = renderHook(() => useTerminalPalette('dark'));
    const before = result.current;
    expect(before.background).toBe('#1a1a2e');
    rerender();
    expect(result.current).toBe(before);
    act(() => useDesignLanguage.setState({ designLanguage: 'blueprint' }));
    expect(result.current.background).toBe('#0f1d28');
  });
});
