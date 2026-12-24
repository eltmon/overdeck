import { designTerminalPalette, type ColorThemeType, type TerminalPalette } from '@overdeck/contracts';
import { useColorTheme } from './useColorTheme';
import { useDesignLanguage } from './useDesignLanguage';

/**
 * The colors a terminal draws with (PAN-7134 D-10): the selected color theme's, unless that is a
 * built-in and the dashboard theme has its own palette. `resolveTerminalBackground` answers the
 * same for the server. The result is a stable reference until one of the choices changes.
 */
export function useTerminalPalette(mode: ColorThemeType): TerminalPalette {
  const theme = useColorTheme((s) => s.active[mode]);
  const palette = useColorTheme((s) => s.terminalPalette(mode));
  const designLanguage = useDesignLanguage((s) => s.designLanguage);
  return designTerminalPalette(theme, designLanguage) ?? palette;
}
