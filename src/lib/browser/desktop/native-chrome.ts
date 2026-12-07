/**
 * Zoom, viewport and sound of native desktop tabs (PAN-6050 WI-12, P14 D-12).
 *
 * A native tab's page is a desktop guest, so the chrome features act on the guest instead of
 * emulating in the page:
 *   - zoom → `zoom{factor}` (the desktop calls `setZoomFactor`); no `Emulation` call;
 *   - viewport → `viewerSize`: Fill sends null (the guest fills its slot); a Preset or Freeform
 *     sends its CSS size, and the slot letterboxes the guest; no `Emulation` call;
 *   - mute → `audio{muted}` (the desktop calls `setAudioMuted`), on top of P3's in-page mute;
 *   - the guest's `audio-state-changed` comes back as `audible` (desktop-tabs.ts).
 *
 * desktop-tabs.ts installs the port when the host starts; without it nothing is sent.
 */
import type { BrowserTabRender, BrowserViewportSize, DesktopBrowserCommand } from '@overdeck/contracts';

let send: ((command: DesktopBrowserCommand) => void) | null = null;

/** desktop-tabs.ts: where native chrome commands go (the desktop channel). */
export function setNativeChromePort(port: ((command: DesktopBrowserCommand) => void) | null): void {
  send = port;
}

interface NativeTarget {
  readonly tabId?: string;
  readonly render?: BrowserTabRender;
}

const nativeId = (tab: NativeTarget): string | null => (tab.render === 'desktop' && tab.tabId !== undefined ? tab.tabId : null);

/** Zooms a native tab's guest; false for a streamed tab, which zooms by emulation. */
export function nativeZoom(tab: NativeTarget, factor: number): boolean {
  const tabId = nativeId(tab);
  if (tabId === null) return false;
  send?.({ type: 'zoom', tabId, factor });
  return true;
}

/** Sizes a native tab's guest (null fills its slot); false for a streamed tab. */
export function nativeViewerSize(tab: NativeTarget, size: BrowserViewportSize | null): boolean {
  const tabId = nativeId(tab);
  if (tabId === null) return false;
  send?.({ type: 'viewerSize', tabId, size: size === null ? null : { width: Math.round(size.width), height: Math.round(size.height) } });
  return true;
}

/** Mutes or unmutes a native tab's guest; false for a streamed tab. */
export function nativeMuted(tab: NativeTarget, muted: boolean): boolean {
  const tabId = nativeId(tab);
  if (tabId === null) return false;
  send?.({ type: 'audio', tabId, muted });
  return true;
}
