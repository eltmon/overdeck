import { designTerminalPalette, effectiveTerminalPalette } from '@overdeck/contracts';
import { loadGlobalConfigNoMigration } from '../config-yaml/load.js';
import { getUiTheme, TERMINAL_BG } from '../ui-theme.js';
import { resolveColorThemeSelection } from './selection.js';

/**
 * The effective terminal background for a new tmux session's window-style
 * stamp: the active color theme's terminal background for the current
 * mode, or the dashboard theme's own while that color theme is a built-in
 * (PAN-7134; the browser's twin is `useTerminalPalette`). Falls back to `TERMINAL_BG` on any error — a dashboard with no
 * color theme set still gets a correct background.
 */
export async function resolveTerminalBackground(): Promise<string> {
  let mode: 'light' | 'dark';
  try {
    mode = await getUiTheme();
  } catch {
    return TERMINAL_BG.dark;
  }

  try {
    const [selection, { config }] = await Promise.all([resolveColorThemeSelection(), loadGlobalConfigNoMigration()]);
    const theme = selection[mode];
    return (designTerminalPalette(theme, config.ui.theme) ?? effectiveTerminalPalette(theme)).background;
  } catch {
    return TERMINAL_BG[mode];
  }
}
