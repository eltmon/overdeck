/**
 * The phone's appearance setting (PAN-5041): System / Light / Dark, held in `localStorage` under
 * `overdeck.appearance`. `installAppearance` applies it immediately, on every write, and on every
 * system-appearance change, to the dashboard theme, the system bars, and the native chrome via the
 * `OverdeckAppearance` plugin.
 *
 * The interface theme (PAN-7975, `phoneTheme.ts`) is a second, independent choice. Native controls follow
 * light or dark only; the icons of the system bars follow the surface that the page paints below them
 * (`systemBars.ts`), which a theme can make dark in light mode.
 *
 * The store itself (key, read, write, subscribe, resolve) lives in the frontend leaf module
 * `src/dashboard/frontend/src/lib/appearance.ts`, shared with the `/m` web shell (PAN-5208); this
 * module re-exports it and keeps only the native side effects.
 */
import type { DesignLanguage } from '@overdeck/contracts';

import { useDesignLanguage } from '../../../../src/dashboard/frontend/src/hooks/useDesignLanguage';
import { useTheme } from '../../../../src/dashboard/frontend/src/hooks/useTheme';
import {
  type Appearance,
  onAppearanceChange,
  readAppearance,
  resolveAppearance,
  type ResolvedTheme,
} from '../../../../src/dashboard/frontend/src/lib/appearance';
import { OverdeckAppearance } from '../native/appearance';
import { onPhoneThemeChange, phoneTheme } from './phoneTheme';
import { type BarEdge, barSurface, setBarStyle, watchBars } from './systemBars';

export {
  APPEARANCE_KEY,
  APPEARANCES,
  type Appearance,
  onAppearanceChange,
  readAppearance,
  resolveAppearance,
  type ResolvedTheme,
  useAppearance,
  writeAppearance,
} from '../../../../src/dashboard/frontend/src/lib/appearance';

export interface AppearanceDeps {
  setTheme(theme: ResolvedTheme): void;
  /** The theme's name for shared code that cannot read it from CSS, such as the terminal. */
  setDesignLanguage(theme: DesignLanguage): void;
  /** The surface a system bar lies on: `dark` means light icons. */
  setBar(edge: BarEdge, surface: ResolvedTheme): void;
  /** What the page paints below a bar; null when the bar lies on the window, which follows light or dark. */
  surface(edge: BarEdge): ResolvedTheme | null;
  /** Calls back when a surface may have changed (false) or the system may have reset the bars (true). */
  watch(listener: (reset: boolean) => void): () => void;
  setNative(appearance: Appearance): void;
  media: {
    matches: boolean;
    addEventListener(type: 'change', listener: () => void): void;
    removeEventListener(type: 'change', listener: () => void): void;
  };
}

/** Applies now, then on every appearance or theme write, every system-appearance change and every return to the app. Returns the uninstaller. */
export function installAppearance(deps: AppearanceDeps): () => void {
  const mode = () => resolveAppearance(readAppearance(), deps.media.matches);
  const bars: Partial<Record<BarEdge, ResolvedTheme>> = {};
  const applyBars = (reset: boolean) => {
    for (const edge of ['top', 'bottom'] as const) {
      const surface = deps.surface(edge) ?? mode();
      if (!reset && bars[edge] === surface) continue;
      bars[edge] = surface;
      deps.setBar(edge, surface);
    }
  };
  let applied: ResolvedTheme | null = null;
  const apply = () => {
    applied = mode();
    deps.setTheme(applied);
    applyBars(true);
  };

  deps.setDesignLanguage(phoneTheme().theme);
  apply();
  deps.setNative(readAppearance());

  const onChange = () => {
    apply();
    deps.setNative(readAppearance());
  };
  const unsubscribeChange = onAppearanceChange(onChange);

  const onMediaChange = () => apply();
  deps.media.addEventListener('change', onMediaChange);

  const unsubscribeTheme = onPhoneThemeChange(() => {
    deps.setDesignLanguage(phoneTheme().theme);
    applyBars(false);
  });
  const unwatch = deps.watch((reset) => {
    // The phone may have gone from light to dark while the app was in the background.
    if (reset && mode() !== applied) apply();
    else applyBars(reset);
  });

  return () => {
    unsubscribeChange();
    unsubscribeTheme();
    unwatch();
    deps.media.removeEventListener('change', onMediaChange);
  };
}

/** Production deps: `useTheme`, `useDesignLanguage`, the system bars, `OverdeckAppearance` and `matchMedia('(prefers-color-scheme: dark)')`. */
export function defaultAppearanceDeps(): AppearanceDeps {
  return {
    setTheme: (theme) => useTheme.getState().setTheme(theme),
    // The state only: its own setter would write the computer's setting.
    setDesignLanguage: (designLanguage) => useDesignLanguage.setState({ designLanguage }),
    setBar: setBarStyle,
    surface: barSurface,
    watch: watchBars,
    setNative: (appearance) => {
      void OverdeckAppearance.set({ appearance }).catch((e: unknown) => {
        console.warn('[appearance] native set failed', e);
      });
    },
    media: window.matchMedia('(prefers-color-scheme: dark)'),
  };
}
