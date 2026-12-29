/**
 * The ink of the native status and navigation bars (PAN-7975). The bars are transparent, so their icons
 * lie on whatever the page paints below them: a dark header in light mode (Blueprint, Kelp, Kiln), a page
 * without a header, or a sheet. The page is measured, because no theme or screen has to declare it.
 */
import { SystemBars, SystemBarsStyle, SystemBarType } from '@capacitor/core';

import type { ResolvedTheme } from '../../../../src/dashboard/frontend/src/lib/appearance';
import { shellPlatform } from './platform';

export type BarEdge = 'top' | 'bottom';

type Rgba = readonly [number, number, number, number];

/** A computed color as 0..1 channels; null for a notation that no theme token computes to. */
export function parseColor(value: string): Rgba | null {
  const srgb = value.startsWith('color(srgb ');
  if (!srgb && !value.startsWith('rgb')) return null;
  const numbers = (value.match(/-?[\d.]+(?:e[+-]?\d+)?/gi) ?? []).map(Number);
  if (numbers.length < 3) return null;
  const scale = srgb ? 1 : 255;
  return [numbers[0]! / scale, numbers[1]! / scale, numbers[2]! / scale, numbers[3] ?? 1];
}

/** Whether light icons read better than dark ones on these paints, listed from the top one down; null when nothing is opaque. */
export function surfaceOf(paints: readonly string[]): ResolvedTheme | null {
  let [r, g, b, covered] = [0, 0, 0, 0];
  for (const paint of paints) {
    const color = parseColor(paint);
    if (!color) continue;
    const share = (1 - covered) * color[3];
    r += color[0] * share;
    g += color[1] * share;
    b += color[2] * share;
    covered += share;
    if (covered > 0.999) break;
  }
  if (covered <= 0.999) return null;
  const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  // White wins where 1.05 / (L + 0.05) is above (L + 0.05) / 0.05.
  return (luminance + 0.05) ** 2 < 0.0525 ? 'dark' : 'light';
}

/** What the page paints at the edge of the screen, in the middle of the bar. */
export function barSurface(edge: BarEdge): ResolvedTheme | null {
  if (typeof document.elementsFromPoint !== 'function') return null;
  const elements = document.elementsFromPoint(innerWidth / 2, edge === 'top' ? 1 : innerHeight - 1);
  return surfaceOf(elements.map((element) => getComputedStyle(element).backgroundColor));
}

/** `dark` is a dark surface: light icons. */
export function setBarStyle(edge: BarEdge, surface: ResolvedTheme): void {
  // The iOS plugin ignores `bar`, so a style for the navigation bar would change the status bar. iOS
  // colors the home indicator by itself.
  if (edge === 'bottom' && shellPlatform() === 'ios') return;
  const style = surface === 'dark' ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
  void SystemBars.setStyle({ style, bar: edge === 'top' ? SystemBarType.StatusBar : SystemBarType.NavigationBar }).catch((e: unknown) => {
    console.warn('[appearance] system bar set failed', e);
  });
}

const MEASURE_DELAY_MS = 100;

/**
 * Calls back with false when the page may paint something else at the edges, and with true when the app
 * comes back or the screen turns, because the system may then have reset the bars.
 */
export function watchBars(listener: (reset: boolean) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // At most ten measurements a second while a conversation streams.
  const observer = new MutationObserver(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      listener(false);
    }, MEASURE_DELAY_MS);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  const onVisible = () => {
    if (document.visibilityState === 'visible') listener(true);
  };
  const onResize = () => listener(true);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('resize', onResize);
  return () => {
    clearTimeout(timer);
    observer.disconnect();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('resize', onResize);
  };
}
