/**
 * PAN-6050 (P14): the renderer's access to the desktop app's native browser tabs. Null outside
 * the desktop app and in desktop builds without the bridge.
 */

/** The `<webview>` preferences attribute; desktop main forces the same values (webview-guard.ts). */
export const NATIVE_WEBVIEW_PREFERENCES = 'contextIsolation=true,sandbox=true,nodeIntegration=false'

/** Where a guest no pane shows waits: off screen, still painting (CP-14.2). */
export const OFFSCREEN_GUEST = { left: -10_000, top: 0, width: 1280, height: 800 } as const

export function desktopBrowserBridge(): OverdeckDesktopBrowserBridge | null {
  if (typeof window === 'undefined') return null
  const bridge = window.overdeckBridge
  return bridge?.isDesktopApp() === true ? (bridge.browser ?? null) : null
}

/** True in the desktop app when native browser tabs can be shown here. */
export function isNativeBrowserHost(): boolean {
  return desktopBrowserBridge() !== null
}
