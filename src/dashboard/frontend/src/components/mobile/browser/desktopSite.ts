/**
 * Desktop site (PAN-6051 D-7): a phone-held toggle, stored per machine in this WebView's
 * localStorage. Off, the phone (as controller) sizes the page to its own screen; on, it sizes the
 * page 1280 CSS px wide with its screen's aspect, and the canvas scales the frame to fit. It never
 * sends `adjust`, which would persist on the tab for desktop viewers, and it applies only while the
 * phone controls the tab.
 */
import { BROWSER_VIEWPORT_MAX_AREA, BROWSER_VIEWPORT_MAX_DIMENSION, BROWSER_VIEWPORT_MIN_DIMENSION } from '@overdeck/contracts';

export const DESKTOP_SITE_KEY = 'overdeck.phoneBrowser.desktopSite';
export const DESKTOP_SITE_WIDTH = 1280;

export function readDesktopSite(): boolean {
  try {
    return window.localStorage.getItem(DESKTOP_SITE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeDesktopSite(on: boolean): void {
  try {
    if (on) window.localStorage.setItem(DESKTOP_SITE_KEY, '1');
    else window.localStorage.removeItem(DESKTOP_SITE_KEY);
  } catch {
    // Storage may be off (private mode); the toggle still applies until the viewer closes.
  }
}

/** The page size for a phone stage of `size` CSS px with Desktop site on, within the contract's bounds. */
export function desktopSiteResize(size: { readonly width: number; readonly height: number }): { width: number; height: number } {
  const aspect = size.width > 0 ? size.height / size.width : 1;
  const maxHeight = Math.min(BROWSER_VIEWPORT_MAX_DIMENSION, Math.floor(BROWSER_VIEWPORT_MAX_AREA / DESKTOP_SITE_WIDTH));
  const height = Math.min(maxHeight, Math.max(BROWSER_VIEWPORT_MIN_DIMENSION, Math.round(DESKTOP_SITE_WIDTH * aspect)));
  return { width: DESKTOP_SITE_WIDTH, height };
}
